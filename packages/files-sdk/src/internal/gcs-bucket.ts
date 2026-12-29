/**
 * The adapter for one Cloud Storage bucket. `gcs()` and `firebaseStorage()`
 * differ in how they find a bucket and its credentials, and in what they call
 * themselves; everything they do with it is here.
 */
import type { Buffer } from "node:buffer";
import { once } from "node:events";
import { addAbortSignal, PassThrough, Readable } from "node:stream";
import { finished, pipeline } from "node:stream/promises";

import type {
  Bucket,
  File,
  FileMetadata,
  GenerateSignedPostPolicyV4Options,
} from "@google-cloud/storage";

import type {
  Adapter,
  ByteRange,
  FileInfo,
  SignedUpload,
  UploadProgress,
  UploadResult,
} from "../index.js";
import {
  DEFAULT_URL_EXPIRES_IN,
  isMultipartRequested,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  resolveUrlStrategy,
  resumableChunkSize,
  streamedRangeSize,
} from "./core.js";
import { defineAdapter } from "./define-adapter.js";
import { FilesError } from "./errors.js";
import { createGcsResumableDriver } from "./gcs-resumable.js";
import { isNumber, isObject, isString } from "./is.js";
import { isJsonArray, isJsonObject } from "./json.js";
import { guardKeys, refusedKey } from "./key-guard.js";
import {
  holdErrors,
  toNodeReadable,
  toWebStream,
  uint8ToBuffer,
} from "./node-stream.js";
import { createStoredFile } from "./stored-file.js";

type BucketAdapter<Raw> = Adapter<Raw> & { readonly bucket: string };

export interface GcsBucketConfig<Raw> {
  bucket: Bucket;
  bucketName: string;
  defaultUrlExpiresIn?: number | undefined;
  mapError: (cause: unknown) => FilesError;
  /** The adapter's name, which its own errors start with. */
  name: string;
  publicBaseUrl?: string | undefined;
  raw: Raw;
}

const expiresAt = (seconds: number): number => Date.now() + seconds * 1000;

// V4 signing caps a signed URL or POST policy at 7 days, and
// `@google-cloud/storage` throws above that in code on every signing call.
const V4_MAX_EXPIRES_IN = 604_800;

/**
 * Reject an expiry V4 can't sign up front: past its 7-day ceiling, or not a
 * whole number of seconds from 1. The SDK's own refusal is a plain `Error`,
 * which would map to a retryable `Provider` — retrying a request that can
 * never be signed — and a zero can slip past it as a URL that is dead on
 * arrival. Matches the S3 adapters' SigV4 check.
 */
const assertV4ExpiresIn = (name: string, expiresIn: number): void => {
  if (expiresIn > V4_MAX_EXPIRES_IN) {
    throw new FilesError(
      "Invalid",
      `${name}: signed URLs must expire within ${V4_MAX_EXPIRES_IN} seconds (7 days), the V4 signing limit; got expiresIn ${expiresIn}.`
    );
  }

  if (!(Number.isInteger(expiresIn) && expiresIn >= 1)) {
    throw new FilesError(
      "Invalid",
      `${name}: a signed URL's expiry must be a whole number of seconds, at least 1; got expiresIn ${expiresIn}.`
    );
  }
};

/** GCS and Firebase Storage share one client, so they fail alike. */
export const gcsErrorMapper = (providerLabel: string) =>
  makeErrorMapper({
    codes: {
      conflict: new Set(),
      notFound: new Set(),
      unauthorized: new Set(),
    },
    extract: (cause) => {
      const e = isObject(cause) ? cause : undefined;
      // GCS ApiError carries the HTTP status on `code` (number). Some auth
      // errors and lower-level wrappers use `status` instead. String `code`
      // values (e.g. "ENOTFOUND") fall through to Provider — we don't try to
      // classify network errors as anything more specific.
      let status: number | undefined;

      if (e && "code" in e && isNumber(e.code)) {
        status = e.code;
      } else if (e && "status" in e && isNumber(e.status)) {
        ({ status } = e);
      }

      const message =
        e && "message" in e && isString(e.message) ? e.message : undefined;

      return {
        ...(message && { message }),
        ...(status !== undefined && { status }),
      };
    },
    providerLabel,
  });

const bufferToUint8 = (buf: Buffer): Uint8Array =>
  new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

/** What `createReadStream` announces a response with. */
type ReadResponse = Readable & { request?: { agent?: unknown } };

/**
 * Keep a read that ends early to itself. The SDK then destroys the agent that
 * the response's request went through, to be sure the connection is closed. On
 * Node the whole process shares that agent, so dropping one download aborted
 * every other request. So the agent is taken off the response, and the one
 * connection closed here: SDK versions on node-fetch 2 leave it open.
 */
const isolateReads = (file: File): File => {
  const open = file.createReadStream.bind(file);

  file.createReadStream = (options) =>
    open(options).once("response", (response: ReadResponse) => {
      if (response.request) {
        response.request.agent = undefined;
      }

      response.once("unpipe", (connection: Readable) => {
        if (!connection.readableEnded) {
          connection.destroy();
        }
      });
    });

  return file;
};

/**
 * Read an object through a stream of our own. The SDK pipes the response into
 * its stream when it arrives. If that has been destroyed by then, the pipe
 * throws where no caller can catch it, which ends the process. So giving up on
 * the read destroys ours, and the SDK's once its response is in.
 */
const openRead = (
  file: File,
  range: Parameters<File["createReadStream"]>[0]
): Readable => {
  const source = file.createReadStream(range);
  const read = new PassThrough();
  let response: Promise<unknown> | undefined;

  // Emitted as the request goes out.
  source.once("reading", () => {
    response = Promise.allSettled([once(source, "response")]);
  });

  read.once("close", async () => {
    await response;
    source.destroy();
  });

  const relay = async (): Promise<void> => {
    try {
      await finished(source);
    } catch (error) {
      read.destroy(error instanceof Error ? error : undefined);
    }
  };

  void relay();
  source.pipe(read);

  return holdErrors(read);
};

/**
 * Write a body through `createWriteStream` (what `file.save()` does
 * internally), piping either the web stream or the buffered body in and wiring
 * `progress` events to `report`. `signal` aborts the pipeline, which destroys
 * the source and the write stream — cancelling the in-flight upload request —
 * so an aborted or timed-out upload can't land later over a newer write. The
 * pipeline detaches its abort listener once it settles.
 */
const writeObject = async (
  file: File,
  data: Uint8Array | ReadableStream<Uint8Array>,
  writeOpts: Parameters<File["createWriteStream"]>[0],
  report: ((progress: UploadProgress) => void) | undefined,
  contentLength: number | undefined,
  signal: AbortSignal | undefined
): Promise<void> => {
  const writeStream = file.createWriteStream(writeOpts);

  if (report) {
    writeStream.on("progress", (evt: { bytesWritten?: number }) =>
      report(
        contentLength === undefined
          ? { loaded: evt.bytesWritten ?? 0 }
          : { loaded: evt.bytesWritten ?? 0, total: contentLength }
      )
    );
  }

  const source =
    data instanceof ReadableStream
      ? toNodeReadable(data)
      : Readable.from(uint8ToBuffer(data));

  await pipeline(source, writeStream, signal ? { signal } : {});
};

/**
 * The stored object a finished write produced. The write stream settles only
 * after the upload response, whose object resource the SDK keeps on
 * `file.metadata` — authoritative for this write, unlike a follow-up read that
 * could see a concurrent writer's object, and available to a create-only
 * ("Storage Object Creator") account that may not read objects back. Only a
 * response without an etag falls back to a read, and that read is
 * best-effort: the object has already landed.
 */
const uploadedMetadata = async (
  file: File
): Promise<FileMetadata | undefined> => {
  if (file.metadata?.etag) {
    return file.metadata;
  }

  try {
    const [meta] = await file.getMetadata();

    return meta;
  } catch {
    return file.metadata;
  }
};

/** What Cloud Storage says of a bucket, where a missing object has its name. */
const MISSING_BUCKET = /^The specified bucket does not exist/u;

interface StoredObjectMeta {
  contentType: string;
  etag?: string;
  lastModified?: number;
  metadata?: Record<string, string>;
  size: number;
}

/**
 * How many bytes a streamed read yields, or 0 when that can't be known: the
 * SDK gunzips an object stored with `Content-Encoding: gzip` on the way out,
 * and `size` counts the compressed bytes.
 */
const streamedSize = (
  meta: FileMetadata,
  size: number,
  range: ByteRange | undefined
): number => {
  if (meta.contentEncoding === "gzip") {
    return 0;
  }

  return range ? streamedRangeSize(size, range) : size;
};

const metaToStored = (meta: FileMetadata | undefined): StoredObjectMeta => {
  // SAFETY: GCS stores custom metadata as strings on the wire; the SDK's
  // `metadata` type admits numbers, booleans and `null` only on the write
  // side (they are stringified, `null` deletes), so a read-back value is
  // always a string record.
  const userMeta = meta?.metadata as Record<string, string> | undefined;
  const updated = meta?.updated;

  return {
    contentType: meta?.contentType ?? "application/octet-stream",
    ...(meta?.etag && { etag: meta.etag }),
    ...(updated && { lastModified: new Date(updated).getTime() }),
    ...(userMeta && { metadata: userMeta }),
    size: Number(meta?.size ?? 0),
  };
};

export const gcsBucketAdapter = <Raw>({
  bucket,
  bucketName,
  defaultUrlExpiresIn = DEFAULT_URL_EXPIRES_IN,
  mapError,
  name,
  publicBaseUrl,
  raw,
}: GcsBucketConfig<Raw>): BucketAdapter<Raw> => {
  // `Files` checks a per-call `expiresIn`; nothing else checks the default.
  assertV4ExpiresIn(name, defaultUrlExpiresIn);

  const adapter = defineAdapter<BucketAdapter<Raw>>(mapError, {
    bucket: bucketName,
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      // Pub/Sub notifications (and Eventarc).
      events: { format: "gcs" },
      metadata: true,
      // A plain `url()` returns the permanent `publicBaseUrl` link when set.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // `copy()` is a server-side GCS object copy.
      serverSideCopy: true,
      // `signedUploadUrl()` mints a V4 signed PUT, or a V4 POST policy whose
      // `content-length-range` enforces `maxSize`; `contentType` is bound into
      // either signature. Both share V4's 7-day ceiling.
      signedUpload: {
        contentType: true,
        maxExpiresIn: V4_MAX_EXPIRES_IN,
        maxSize: true,
        supported: true,
      },
      // `url()` returns a V4 signed URL (or `publicBaseUrl` when set and
      // neither `expiresIn` nor a response override is passed), with
      // `responseContentDisposition` bound as `responseDisposition` and
      // `responseContentType` as `responseType`. The SDK rejects an expiry
      // past V4's 7-day limit, so declare that ceiling.
      signedUrl: {
        contentType: true,
        disposition: true,
        expiry: "exact",
        maxExpiresIn: V4_MAX_EXPIRES_IN,
        supported: true,
      },
      uploadProgress: true,
    },
    async copy(from, to) {
      await bucket.file(from).copy(bucket.file(to));
    },
    async delete(key) {
      try {
        await bucket.file(key).delete();
      } catch (error) {
        const mapped = mapError(error);

        // Nothing to delete is a success, but not because the bucket is
        // missing, which the client's own `ignoreNotFound` would also hide.
        if (mapped.code !== "NotFound" || MISSING_BUCKET.test(mapped.message)) {
          throw mapped;
        }
      }
    },
    async download(key, downloadOpts) {
      const file = isolateReads(bucket.file(key));
      const range = downloadOpts?.range;

      // GCS's `start`/`end` byte offsets are inclusive on both ends, so a
      // ByteRange maps over with no translation.
      const rangeOpts = range
        ? {
            start: range.start,
            ...(range.end !== undefined && { end: range.end }),
          }
        : undefined;

      if (downloadOpts?.as === "stream") {
        // Stream path needs metadata up front for size/type — the stream
        // itself only carries bytes. One extra round trip vs. the buffer
        // path; same trade-off as S3's HEAD-then-GET on stream downloads.
        const [meta] = await file.getMetadata();
        const m = metaToStored(meta);

        return createStoredFile(
          { key, ...m, size: streamedSize(meta, m.size, range) },
          {
            factory: () => {
              const read = openRead(file, rangeOpts);

              // The SDK takes no signal, so an abort has to end the read.
              if (downloadOpts.signal) {
                addAbortSignal(downloadOpts.signal, read);
              }

              return toWebStream(read);
            },
            kind: "stream",
          }
        );
      }

      // Buffer path: parallel fetch of body and metadata so we surface
      // etag/lastModified/contentType without serialized round trips.
      const [downloadResult, metaResult] = await Promise.all([
        file.download(rangeOpts),
        file.getMetadata(),
      ]);

      const [buf] = downloadResult;
      const [meta] = metaResult;
      const m = metaToStored(meta);
      const bytes = bufferToUint8(buf);

      return createStoredFile(
        { key, ...m, size: bytes.byteLength },
        { data: bytes, kind: "buffer" }
      );
    },
    async exists(key) {
      const [exists] = await bucket.file(key).exists();

      return exists;
    },
    async head(key) {
      const [meta] = await bucket.file(key).getMetadata();

      return { key, ...metaToStored(meta) };
    },
    async list(options) {
      // getFiles returns [files, nextQuery, apiResponse]; the third element
      // carries `prefixes` (the common prefixes) when a delimiter is set.
      const [files, nextQuery, apiResponse] = await bucket.getFiles({
        autoPaginate: false,
        ...(options?.prefix && { prefix: options.prefix }),
        ...(options?.limit !== undefined && { maxResults: options.limit }),
        ...(options?.cursor && { pageToken: options.cursor }),
        ...(options?.delimiter && { delimiter: options.delimiter }),
      });

      const items: FileInfo[] = files.map((f) => ({
        key: f.name,
        ...metaToStored(f.metadata),
      }));

      const cursor = nextQuery?.pageToken;

      // The raw API response is untyped; `prefixes` is the JSON string list
      // of common prefixes for a delimiter listing.
      const prefixes =
        isJsonObject(apiResponse) && isJsonArray(apiResponse.prefixes)
          ? apiResponse.prefixes.filter(isString)
          : undefined;

      return {
        items,
        ...(cursor && { cursor }),
        ...(prefixes?.length && { prefixes }),
      };
    },
    name,
    raw,
    resumableUpload(key, resumableOpts) {
      return createGcsResumableDriver({
        bucket: bucketName,
        file: bucket.file(key),
        key,
        opts: resumableOpts,
        wrapErr: mapError,
      });
    },
    async signedUploadUrl(key, signOpts): Promise<SignedUpload> {
      assertV4ExpiresIn(name, signOpts.expiresIn);

      // A size floor rides on the POST policy's `content-length-range`, which
      // only `maxSize` selects. A signed PUT has no size condition at all, so
      // a positive `minSize` on its own can't be enforced. (`0` asks for
      // nothing, so it holds trivially.)
      if (
        signOpts.maxSize === undefined &&
        signOpts.minSize !== undefined &&
        signOpts.minSize > 0
      ) {
        throw new FilesError(
          "Unsupported",
          `${name}: \`minSize\` is enforced only by the signed POST policy that \`maxSize\` selects; a signed PUT has no size condition. Pass \`maxSize\` as well, or omit \`minSize\`.`
        );
      }

      const file = bucket.file(key);

      if (signOpts.maxSize !== undefined) {
        const minSize = signOpts.minSize ?? 1;

        const conditions: unknown[][] = [
          ["content-length-range", minSize, signOpts.maxSize],
        ];

        if (signOpts.contentType) {
          conditions.push(["eq", "$Content-Type", signOpts.contentType]);
        }

        const policyOpts: GenerateSignedPostPolicyV4Options = {
          conditions,
          expires: expiresAt(signOpts.expiresIn),
          ...(signOpts.contentType && {
            fields: { "content-type": signOpts.contentType },
          }),
        };

        const [policy] = await file.generateSignedPostPolicyV4(policyOpts);

        return { fields: policy.fields, method: "POST", url: policy.url };
      }

      const [url] = await file.getSignedUrl({
        action: "write",
        expires: expiresAt(signOpts.expiresIn),
        version: "v4",
        ...(signOpts.contentType && { contentType: signOpts.contentType }),
      });

      return {
        ...(signOpts.contentType && {
          headers: { "Content-Type": signOpts.contentType },
        }),
        method: "PUT",
        url,
      };
    },
    async upload(key, body, options) {
      const { cacheControl, metadata, multipart, onProgress, signal } =
        options ?? {};

      const { data, contentType, contentLength } = await normalizeBody(
        body,
        options?.contentType
      );

      const file = bucket.file(key);
      const wantsMultipart = isMultipartRequested(multipart);
      const chunkSize = resumableChunkSize(multipart);

      const writeOpts = {
        contentType,
        metadata: {
          ...(cacheControl && { cacheControl }),
          ...(metadata && { metadata }),
        },
        // Single-request uploads — the SDK chunks small bodies and uses
        // resumable for large ones by default, but we don't know the body
        // size for streams here and the simple-upload code path is what we
        // want for the v1 surface. Two exceptions opt into the resumable
        // path: progress (only it emits `progress` events) and an explicit
        // `multipart` request (chunked/resumable upload for large files).
        resumable: Boolean(onProgress) || wantsMultipart,
        ...(chunkSize !== undefined && { chunkSize }),
      };

      await writeObject(
        file,
        data,
        writeOpts,
        onProgress,
        contentLength,
        signal
      );

      const meta = await uploadedMetadata(file);
      const updated = meta?.updated;

      return {
        contentType,
        ...(meta?.etag && { etag: meta.etag }),
        key,
        ...(updated && { lastModified: new Date(updated).getTime() }),
        size: contentLength ?? Number(meta?.size ?? 0),
      } satisfies UploadResult;
    },
    async url(key, urlOpts) {
      const strategy = resolveUrlStrategy({
        expiresIn: urlOpts?.expiresIn,
        publicBaseUrl,
        responseContentDisposition: urlOpts?.responseContentDisposition,
        responseContentType: urlOpts?.responseContentType,
      });

      if (strategy === "public" && publicBaseUrl) {
        return joinPublicUrl(publicBaseUrl, key);
      }

      const expiresIn = urlOpts?.expiresIn ?? defaultUrlExpiresIn;
      assertV4ExpiresIn(name, expiresIn);

      const [signed] = await bucket.file(key).getSignedUrl({
        action: "read",
        expires: expiresAt(expiresIn),
        version: "v4",
        ...(urlOpts?.responseContentDisposition && {
          responseDisposition: urlOpts.responseContentDisposition,
        }),
        ...(urlOpts?.responseContentType && {
          responseType: urlOpts.responseContentType,
        }),
      });

      return signed;
    },
  });

  // The client leaves dots as they are in the request path, where `.` and `..`
  // then resolve to the bucket's object listing and the bucket itself: a
  // delete would be a request to delete the bucket.
  return guardKeys(adapter, (key) =>
    key === "." || key === ".."
      ? refusedKey(
          name,
          key,
          "can't be an object name in Google Cloud Storage. The request would address the bucket instead."
        )
      : undefined
  );
};
