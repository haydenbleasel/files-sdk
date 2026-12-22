import type {
  Adapter,
  Body,
  FileInfo,
  OffsetResumableDriver,
  ResumableUploadSession,
  StoredFile,
  UploadResult,
} from "../index.js";
import {
  DEFAULT_URL_EXPIRES_IN,
  joinPublicUrl,
  makeErrorMapper,
  rangedSize,
  resolveUrlStrategy,
} from "../internal/core.js";
import type { ErrorExtract } from "../internal/core.js";
import { FilesError } from "../internal/errors.js";
import { isObject, isString } from "../internal/is.js";
import { inferTypeFromName } from "../internal/mime.js";
import { createStoredFile } from "../internal/stored-file.js";
import {
  SIGV4_MAX_EXPIRES_IN,
  assertHeaderSafeUploadOptions,
  isUnsatisfiableRange,
  sigV4ExpiresInError,
} from "../s3/shared.js";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

const PROVIDER_LABEL = "Bun S3 error";

/**
 * The refusal for a presigned URL lifetime SigV4 can't honor, or `undefined`.
 * Bun signs a longer-than-a-week, zero, negative, or fractional `expiresIn`
 * without complaint, and the URL fails when it's used; fail here instead,
 * matching the rest of the S3 family.
 */
const expiresInError = (expiresIn: number): FilesError | undefined =>
  sigV4ExpiresInError(PROVIDER_LABEL, expiresIn);

// Bun's S3 client strips every leading slash from a key and turns `\` into
// `/` before it builds the request, so `/a` would read, overwrite, or delete
// the object `a`. No spelling of those keys gets through, so refuse them.
const REWRITTEN_KEY = /^\/|\\/u;

/**
 * Whether this client drops the slash `key` ends in, as Bun before 1.5 does
 * (`folder/` becomes `folder`). Signing is local and builds the same path a
 * request would, so the client itself has the answer.
 */
const dropsTrailingSlash = (client: BunS3ClientLike, key: string): boolean => {
  if (!key.endsWith("/")) {
    return false;
  }

  try {
    const [path = ""] = client.presign(key).split("?");

    return !/(?:\/|%2F)$/iu.test(path);
  } catch {
    // It can't sign (no credentials, say): the call itself reports why.
    return false;
  }
};

/** The refusal for a key Bun would send as a different one, or `undefined`. */
const keyError = (
  client: BunS3ClientLike,
  key: string
): FilesError | undefined => {
  let rewrite: string | undefined;

  if (REWRITTEN_KEY.test(key)) {
    rewrite = 'It drops leading slashes and turns "\\" into "/"';
  } else if (dropsTrailingSlash(client, key)) {
    rewrite = "Before Bun 1.5 it drops trailing slashes";
  }

  return rewrite === undefined
    ? undefined
    : new FilesError(
        "Invalid",
        `bun-s3: Bun's S3 client can't address key ${JSON.stringify(key)}. ${rewrite}, so the request would name a different object. Rename the key, or use the \`s3()\` or \`s3Fetch()\` adapter.`
      );
};

export interface BunS3OperationOptions {
  bucket?: string;
  region?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  endpoint?: string;
  virtualHostedStyle?: boolean;
  type?: string;
  contentDisposition?: string;
}

export interface BunS3PresignOptions extends BunS3OperationOptions {
  expiresIn?: number;
  // oxlint-disable-next-line sonarjs/max-union-size -- fixed set of HTTP methods; a literal union is the clearest representation
  method?: "GET" | "POST" | "PUT" | "DELETE" | "HEAD";
}

export interface BunS3Stats {
  size: number;
  lastModified: Date;
  etag: string;
  type: string;
}

export interface BunS3ListObjectsOptions {
  prefix?: string;
  continuationToken?: string;
  delimiter?: string;
  maxKeys?: number;
  startAfter?: string;
  encodingType?: "url";
  fetchOwner?: boolean;
}

export interface BunS3ListObjectsResponse {
  /** Folder groupings, present only when the request set a `delimiter`. */
  commonPrefixes?: { prefix: string }[];
  contents?: {
    eTag?: string;
    key: string;
    lastModified?: string | Date;
    size?: number;
  }[];
  isTruncated?: boolean;
  nextContinuationToken?: string;
}

/**
 * What the adapter hands a client's `write()`. Other `ArrayBufferView`s arrive
 * as a `Uint8Array` over the same bytes: Bun types its views as a closed list,
 * so naming the open-ended interface here would reject `Bun.s3` itself.
 */
export type BunS3WritableBody =
  | string
  | ArrayBuffer
  | Uint8Array
  | Blob
  | Request
  | Response;

export interface BunS3FileLike {
  bytes?: () => Promise<Uint8Array>;
  arrayBuffer: () => Promise<ArrayBuffer>;
  stream: () => ReadableStream<Uint8Array>;
  stat: () => Promise<BunS3Stats>;
  /**
   * Bun's `S3File.slice(begin, end)` — `Blob`-style, so `end` is exclusive.
   * Returns a handle that fetches only that byte range when read. Used to
   * honor {@link DownloadOptions.range}.
   */
  slice: (begin?: number, end?: number, contentType?: string) => BunS3FileLike;
}

export interface BunS3ClientLike {
  file: (path: string) => BunS3FileLike;
  write: (
    path: string,
    data: BunS3WritableBody,
    options?: BunS3OperationOptions
  ) => Promise<number>;
  delete: (path: string) => Promise<void>;
  exists: (path: string) => Promise<boolean>;
  stat: (path: string) => Promise<BunS3Stats>;
  list: (
    input?: BunS3ListObjectsOptions | null
  ) => Promise<BunS3ListObjectsResponse>;
  presign: (path: string, options?: BunS3PresignOptions) => string;
}

export interface BunS3AdapterOptions {
  /**
   * A pre-configured `Bun.S3Client`-shaped instance — for example the global
   * `Bun.s3`, or one constructed with specific credentials elsewhere in your
   * app. When set, the adapter uses it as-is and rejects any of `bucket`,
   * `region`, `endpoint`, `virtualHostedStyle`, `accessKeyId`,
   * `secretAccessKey`, `sessionToken` at construction (they would be silently
   * ignored otherwise). When unset, the adapter constructs its own client
   * from the options below.
   */
  client?: BunS3ClientLike;
  /**
   * S3 bucket name. Scopes operations and is exposed as `adapter.bucket`.
   * Falls back to `S3_BUCKET` / `AWS_BUCKET` via Bun's built-in resolution.
   */
  bucket?: string;
  /**
   * AWS region (e.g. `us-east-1`). Falls back to `S3_REGION` / `AWS_REGION`
   * via Bun's resolution.
   */
  region?: string;
  /**
   * Override the S3 service endpoint. Use this to point at S3-compatible
   * services (R2, DigitalOcean Spaces, Wasabi, MinIO, ...).
   */
  endpoint?: string;
  /**
   * Use virtual-hosted-style addressing (`https://<bucket>.<endpoint>`)
   * instead of path-style. Defaults to `false` — flip on for endpoints that
   * require it.
   */
  virtualHostedStyle?: boolean;
  /**
   * Static access key ID. Skip to let Bun resolve it from
   * `S3_ACCESS_KEY_ID` / `AWS_ACCESS_KEY_ID`.
   */
  accessKeyId?: string;
  /**
   * Static secret access key. Skip to let Bun resolve it from
   * `S3_SECRET_ACCESS_KEY` / `AWS_SECRET_ACCESS_KEY`.
   */
  secretAccessKey?: string;
  /**
   * Static session token for temporary credentials. Skip to let Bun resolve
   * it from `S3_SESSION_TOKEN` / `AWS_SESSION_TOKEN`.
   */
  sessionToken?: string;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing — use this if your bucket is
   * fronted by a CDN or has a public-read policy. Passing `expiresIn` or
   * `responseContentDisposition` still forces a signed URL even when this is
   * set, because a permanent CDN URL can't expire and has no signature in
   * which to bind the override. When unset, `url()` returns a presigned
   * GetObject (1-hour default).
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the presigned URLs returned by `url()`
   * when no per-call `expiresIn` is given. Defaults to 3600 (1 hour). Per-call
   * `url(key, { expiresIn })` overrides.
   */
  defaultUrlExpiresIn?: number;
}

export type BunS3Adapter = Adapter<BunS3ClientLike> & {
  readonly bucket?: string;
};

/** The fields of a Bun `S3Error` (or an S3-shaped rejection) we classify on. */
interface BunS3ErrorFields {
  $metadata?: { httpStatusCode?: number };
  Code?: string;
  code?: string;
  message?: string;
  status?: number;
  statusCode?: number;
}

const extractBunS3Error = (cause: unknown): ErrorExtract => {
  // SAFETY: every field is read optionally; a thrown value that is not a
  // Bun S3 error (or not even an object) just yields no code/status/message.
  const e = cause as BunS3ErrorFields | null | undefined;
  const code = e?.code ?? e?.Code;
  const status = e?.status ?? e?.statusCode ?? e?.$metadata?.httpStatusCode;

  return {
    ...(code && { code }),
    ...(e?.message && { message: e.message }),
    ...(status !== undefined && { status }),
  };
};

const mapBunS3ErrorByCode = makeErrorMapper({
  codes: {
    conflict: new Set(["PreconditionFailed"]),
    notFound: new Set(["NoSuchKey", "NotFound"]),
    // Bun's `S3Error` carries no HTTP status, so a credential failure is
    // recognizable only by the XML `<Code>` it copies from the response (or
    // Bun's own `ERR_S3_*` code). Without one of these a bad key or secret
    // would be a Provider error that `retries` reissues.
    unauthorized: new Set([
      "AccessDenied",
      "ERR_S3_INVALID_SIGNATURE",
      "ERR_S3_INVALID_SESSION_TOKEN",
      "ERR_S3_MISSING_CREDENTIALS",
      "ExpiredToken",
      "InvalidAccessKeyId",
      "InvalidToken",
      "SignatureDoesNotMatch",
    ]),
  },
  extract: extractBunS3Error,
  providerLabel: PROVIDER_LABEL,
});

/**
 * Map a Bun `S3Error` (or any S3-shaped rejection) to a {@link FilesError} —
 * e.g. for errors from calls made on `files.raw`.
 */
export const mapBunS3Error = (cause: unknown): FilesError => {
  const mapped = mapBunS3ErrorByCode(cause);

  if (cause instanceof FilesError || mapped.code !== "Provider") {
    return mapped;
  }

  // `InvalidRange` (416): the range starts past the end of the object. A
  // provider answer, so still `Provider`, but reissuing it can only fail the
  // same way.
  const { code, status } = extractBunS3Error(cause);

  return isUnsatisfiableRange(code, status)
    ? new FilesError("Provider", mapped.message, cause, { permanent: true })
    : mapped;
};

// Bun's `S3Error` carries no HTTP status: Bun reads the failure's class from
// the response body's XML `<Code>`, and a HEAD response has no body. So every
// failed HEAD (`stat()`, `exists()`) other than a 404, which Bun maps to
// `NoSuchKey` itself, arrives as a code-less `UnknownError`, and a 403 looks
// exactly like a 500. Mapped as-is it would be a retryable Provider error.
const BUN_UNCLASSIFIED_CODE = "UnknownError";

// How long the status-probe URL below stays valid. It's used immediately.
const STATUS_PROBE_EXPIRES_IN = 60;

// oxlint-disable-next-line anti-slop/no-unknown-parameters -- a predicate over whatever a `catch` caught
const isUnclassifiedBunError = (error: unknown): boolean => {
  if (!isObject(error)) {
    return false;
  }

  // SAFETY: an object; each field is read optionally.
  const e = error as BunS3ErrorFields;

  return (
    e.code === BUN_UNCLASSIFIED_CODE &&
    e.status === undefined &&
    e.statusCode === undefined &&
    e.$metadata?.httpStatusCode === undefined
  );
};

const stripEtag = (etag: string | undefined): string | undefined =>
  etag?.replaceAll(/^"+|"+$/gu, "");

const bytesFromFile = async (file: BunS3FileLike): Promise<Uint8Array> =>
  file.bytes ? file.bytes() : new Uint8Array(await file.arrayBuffer());

const infoFromStat = (key: string, stat: BunS3Stats): FileInfo => ({
  contentType: stat.type || DEFAULT_CONTENT_TYPE,
  etag: stripEtag(stat.etag),
  key,
  lastModified: stat.lastModified.getTime(),
  size: stat.size,
});

const storedFromStat = (
  key: string,
  stat: BunS3Stats,
  body:
    | { kind: "buffer"; data: Uint8Array }
    | { kind: "stream"; factory: () => ReadableStream<Uint8Array> }
): StoredFile => createStoredFile(infoFromStat(key, stat), body);

// Bun's `S3Stats` exposes its fields as prototype getters, so `{ ...stat }`
// copies none of them (`lastModified` comes back undefined). Copy each field
// explicitly when overriding the size for a ranged read.
const statWithSize = (stat: BunS3Stats, size: number): BunS3Stats => ({
  etag: stat.etag,
  lastModified: stat.lastModified,
  size,
  type: stat.type,
});

const CLIENT_CONSTRUCTION_OPTS = [
  "bucket",
  "region",
  "endpoint",
  "virtualHostedStyle",
  "accessKeyId",
  "secretAccessKey",
  "sessionToken",
] as const satisfies readonly (keyof BunS3AdapterOptions)[];

/** A `Body` in the shapes {@link BunS3WritableBody} allows. */
const toWritableBody = (body: Body): BunS3WritableBody => {
  if (body instanceof ReadableStream) {
    return new Response(body);
  }

  return ArrayBuffer.isView(body)
    ? new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    : body;
};

export const bunS3 = (opts: BunS3AdapterOptions = {}): BunS3Adapter => {
  if (opts.client) {
    // A caller-provided client already owns its bucket/region/credentials.
    // Accepting these alongside would silently ignore them — and worse, the
    // adapter's `.bucket` accessor would report a value the client doesn't
    // actually use. Reject at construction so the mismatch surfaces immediately.
    const conflicting = CLIENT_CONSTRUCTION_OPTS.filter(
      (key) => opts[key] !== undefined
    );

    if (conflicting.length > 0) {
      throw new FilesError(
        "Invalid",
        `bun-s3 adapter: when \`client\` is provided, the client owns its bucket/region/credentials. Remove these conflicting options: ${conflicting.join(", ")}.`
      );
    }
  }

  const client =
    opts.client ??
    (() => {
      // SAFETY: the `Bun` global exists only under the Bun runtime; reading it
      // as optional is what makes its absence checkable below.
      const bun = (
        globalThis as {
          Bun?: {
            S3Client?: new (options?: BunS3OperationOptions) => BunS3ClientLike;
          };
        }
      ).Bun;

      if (!bun?.S3Client) {
        throw new FilesError(
          "Invalid",
          "bun-s3 adapter: Bun.S3Client is only available in the Bun runtime. Pass `client: Bun.s3` or run under Bun."
        );
      }

      return new bun.S3Client({
        ...(opts.bucket && { bucket: opts.bucket }),
        ...(opts.region && { region: opts.region }),
        ...(opts.endpoint && { endpoint: opts.endpoint }),
        ...(opts.virtualHostedStyle !== undefined && {
          virtualHostedStyle: opts.virtualHostedStyle,
        }),
        ...(opts.accessKeyId && { accessKeyId: opts.accessKeyId }),
        ...(opts.secretAccessKey && { secretAccessKey: opts.secretAccessKey }),
        ...(opts.sessionToken && { sessionToken: opts.sessionToken }),
      });
    })();

  /** {@link keyError}, thrown. */
  const assertKey = (key: string): void => {
    const error = keyError(client, key);

    if (error) {
      throw error;
    }
  };

  const defaultUrlExpiresIn =
    opts.defaultUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  const { publicBaseUrl } = opts;

  /**
   * The HTTP status of a HEAD that Bun failed without one (see
   * {@link isUnclassifiedBunError}). Presigns the same HEAD (local signing,
   * no I/O) and sends it with `fetch`, which does expose the status line.
   * `undefined` when the probe can't tell: it failed in transport, or the
   * HEAD now succeeds, in which case the original error stands and stays
   * retryable.
   */
  const probeHeadStatus = async (key: string): Promise<number | undefined> => {
    try {
      const res = await globalThis.fetch(
        client.presign(key, {
          expiresIn: STATUS_PROBE_EXPIRES_IN,
          method: "HEAD",
        }),
        { method: "HEAD" }
      );

      return res.ok ? undefined : res.status;
    } catch {
      return undefined;
    }
  };

  /**
   * Map a failed HEAD. A status-less `UnknownError` is re-classified from a
   * status probe, so a 401/403 surfaces as `Unauthorized` (never retried)
   * instead of a Provider error that `retries` reissues. One extra request,
   * only on that failure path.
   */
  const mapHeadError = async (
    key: string,
    // oxlint-disable-next-line anti-slop/no-unknown-parameters -- whatever Bun's HEAD rejected with, mapped here
    error: unknown
  ): Promise<FilesError> => {
    const mapped = mapBunS3Error(error);

    if (!isUnclassifiedBunError(error)) {
      return mapped;
    }

    const status = await probeHeadStatus(key);

    const byStatus =
      status === undefined ? undefined : mapBunS3Error({ status });

    if (!byStatus || byStatus.code === "Provider") {
      return mapped;
    }

    return new FilesError(byStatus.code, byStatus.message, error);
  };

  const statOrThrow = async (
    key: string,
    stat: () => Promise<BunS3Stats>
  ): Promise<BunS3Stats> => {
    try {
      return await stat();
    } catch (error) {
      throw await mapHeadError(key, error);
    }
  };

  // In-flight resumable uploads. Bun's S3 client exposes no multipart
  // upload-id, so chunks are buffered in-process and written in one call at
  // complete — pause/resume works within a process, but a token can't be
  // resumed in a new one (see `adopt`).
  const pending = new Map<string, { chunks: Uint8Array[]; received: number }>();
  let uploadSeq = 0;

  return {
    bucket: opts.bucket,
    // No `cacheControl` / `metadata`: Bun.s3 exposes no API for either, so the
    // Files wrapper rejects both before a call reaches this adapter.
    capabilities: {
      // Bun's list forwards `delimiter` and returns `commonPrefixes`.
      delimiter: "any",
      // No `events`: Bun resolves its endpoint from env vars or a caller's
      // client, so whether this is AWS S3 (S3 notifications) isn't knowable
      // here. Opt in with `events({ format: "s3" })`.
      // A plain `url(key)` returns the permanent `publicBaseUrl` link when one
      // is configured; an explicit `expiresIn` still presigns.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // Bun's S3 client has no CopyObject helper — `copy()` streams
      // source→dest through this process, so it's not a server-side copy.
      serverSideCopy: false,
      // A presigned PUT capped at SigV4's one-week lifetime. Bun signs only
      // the `host` header and exposes no POST policy, so neither `contentType`
      // nor `maxSize` can be enforced — `signedUploadUrl()` throws on both.
      signedUpload: {
        contentType: false,
        maxExpiresIn: SIGV4_MAX_EXPIRES_IN,
        maxSize: false,
        supported: true,
      },
      // `url()` presigns a GET via Bun's S3 client (or `publicBaseUrl`),
      // capped at SigV4's one-week lifetime. Bun's `presign({ contentDisposition })`
      // signs it in as `response-content-disposition`, and `presign({ type })`
      // as `response-content-type`.
      signedUrl: {
        contentType: true,
        disposition: true,
        expiry: "exact",
        maxExpiresIn: SIGV4_MAX_EXPIRES_IN,
        supported: true,
      },
    },
    /**
     * Client-side stream copy: reads the source through this process and
     * writes it to the destination. Bun's `S3Client` does not expose a
     * server-side `CopyObject` primitive, so unlike the `s3()` adapter
     * (which uses `CopyObjectCommand`) this round-trips bytes through the
     * caller — doubled bandwidth, no atomicity, bounded by your network.
     * Only the source `Content-Type` is preserved; `Content-Disposition`,
     * cache headers, custom user metadata, and ACL are dropped. For
     * server-side copy on the same bucket, reach for the `s3()` adapter.
     */
    async copy(from, to) {
      assertKey(from);
      assertKey(to);

      try {
        const source = client.file(from);
        const stat = await statOrThrow(from, () => source.stat());
        await client.write(to, new Response(source.stream()), {
          type: stat.type || DEFAULT_CONTENT_TYPE,
        });
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    async delete(key) {
      assertKey(key);

      try {
        await client.delete(key);
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    async download(key, downloadOpts) {
      assertKey(key);

      try {
        const file = client.file(key);
        const stat = await statOrThrow(key, () => file.stat());
        const range = downloadOpts?.range;
        // Bun's slice() is Blob-style (exclusive end), so an inclusive
        // ByteRange.end maps to end + 1; the sliced handle issues a ranged GET
        // when read. stat() already happened, so derive the slice length from
        // it rather than a second round trip.
        const sliceEnd = range?.end === undefined ? undefined : range.end + 1;
        const target = range ? file.slice(range.start, sliceEnd) : file;

        if (downloadOpts?.as === "stream") {
          return storedFromStat(
            key,
            range ? statWithSize(stat, rangedSize(stat.size, range)) : stat,
            { factory: () => target.stream(), kind: "stream" }
          );
        }

        const bytes = await bytesFromFile(target);

        return storedFromStat(
          key,
          range ? statWithSize(stat, bytes.byteLength) : stat,
          { data: bytes, kind: "buffer" }
        );
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    async exists(key) {
      assertKey(key);

      try {
        return await client.exists(key);
      } catch (error) {
        const mapped = await mapHeadError(key, error);

        if (mapped.code === "NotFound") {
          return false;
        }

        throw mapped;
      }
    },
    async head(key) {
      assertKey(key);

      try {
        return infoFromStat(
          key,
          await statOrThrow(key, () => client.stat(key))
        );
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    async list(options) {
      try {
        const result = await client.list({
          ...(options?.prefix && { prefix: options.prefix }),
          ...(options?.limit !== undefined && { maxKeys: options.limit }),
          ...(options?.cursor && { continuationToken: options.cursor }),
          ...(options?.delimiter && { delimiter: options.delimiter }),
        });

        const items = (result.contents ?? []).map((obj): FileInfo => {
          const lastModified = obj.lastModified
            ? new Date(obj.lastModified).getTime()
            : undefined;

          return {
            // A list response carries no `Content-Type`, so approximate it
            // from the key like the rest of the S3 family (`s3()`,
            // `s3Fetch()`) instead of labelling every object a binary blob.
            // Unknown extensions still fall back to `DEFAULT_CONTENT_TYPE`.
            contentType: inferTypeFromName(obj.key),
            etag: stripEtag(obj.eTag),
            key: obj.key,
            lastModified:
              lastModified === undefined || Number.isNaN(lastModified)
                ? undefined
                : lastModified,
            size: obj.size ?? 0,
          };
        });

        const prefixes = (result.commonPrefixes ?? []).map((p) => p.prefix);

        return {
          cursor: result.isTruncated ? result.nextContinuationToken : undefined,
          items,
          ...(prefixes.length && { prefixes }),
        };
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    name: "bun-s3",
    raw: client,
    resumableUpload(key, resumableOpts): OffsetResumableDriver {
      assertKey(key);

      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // before a resumable upload reaches here — Bun.s3 exposes neither.
      let uploadId: string | undefined;
      let contentType = DEFAULT_CONTENT_TYPE;

      const requirePending = () => {
        const entry =
          uploadId === undefined ? undefined : pending.get(uploadId);

        if (!entry) {
          throw new FilesError(
            "Unsupported",
            "bun-s3: resumable session not found — bun-s3 uploads are in-process only and can't resume in a new instance."
          );
        }

        return entry;
      };

      return {
        adopt(session: ResumableUploadSession) {
          if (session.provider !== "bun-s3") {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on a bun-s3 adapter.`
            );
          }

          if (session.key !== key) {
            throw new FilesError(
              "Invalid",
              "Resume token does not match this upload's key."
            );
          }

          ({ uploadId } = session);
          ({ contentType } = session);
        },
        begin(meta): Promise<ResumableUploadSession> {
          try {
            assertHeaderSafeUploadOptions(PROVIDER_LABEL, {
              contentType: meta.contentType,
            });
          } catch (error) {
            return Promise.reject(error);
          }

          uploadSeq += 1;
          uploadId = `bun-${uploadSeq}`;
          ({ contentType } = meta);
          pending.set(uploadId, { chunks: [], received: 0 });

          return Promise.resolve({
            contentType,
            key,
            provider: "bun-s3",
            uploadId,
          });
        },
        async complete(): Promise<UploadResult> {
          const entry = requirePending();
          const bytes = new Uint8Array(entry.received);
          let offset = 0;

          for (const chunk of entry.chunks) {
            bytes.set(chunk, offset);
            offset += chunk.byteLength;
          }

          try {
            await client.write(key, bytes, { type: contentType });
          } catch (error) {
            throw mapBunS3Error(error);
          }

          // The object has committed, so the buffered session is done.
          // SAFETY: `requirePending()` above throws unless a session was
          // begun or adopted, which is what sets `uploadId`.
          pending.delete(uploadId as string);

          // Best-effort, as in `upload()`: the stat only decorates the result,
          // so a principal allowed PutObject but not HeadObject (or a
          // transient HEAD failure) must not turn a finished upload into an
          // error, whose retry would write the whole body again.
          try {
            const stat = await client.stat(key);

            return {
              contentType: stat.type || contentType,
              etag: stripEtag(stat.etag),
              key,
              lastModified: stat.lastModified.getTime(),
              size: stat.size,
            };
          } catch {
            return { contentType, key, size: bytes.byteLength };
          }
        },
        discard() {
          if (uploadId !== undefined) {
            pending.delete(uploadId);
          }

          return Promise.resolve();
        },
        mode: "offset",
        partSize:
          isObject(resumableOpts.multipart) && resumableOpts.multipart.partSize
            ? resumableOpts.multipart.partSize
            : 8 * 1024 * 1024,
        probe(): Promise<{ nextOffset: number }> {
          return Promise.resolve({ nextOffset: requirePending().received });
        },
        uploadAt({ offset, data }): Promise<{ nextOffset: number }> {
          const entry = requirePending();
          entry.chunks.push(new Uint8Array(data));
          entry.received = offset + data.byteLength;

          return Promise.resolve({ nextOffset: entry.received });
        },
      };
    },
    signedUploadUrl(key, signOpts) {
      if (signOpts.maxSize !== undefined) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "bun-s3 adapter: `maxSize` is not supported because Bun.s3 exposes presigned URLs, not S3 POST policy fields."
          )
        );
      }

      // Same gap for a size floor: a presigned PUT has no size condition.
      // `minSize: 0` asks for nothing, so it holds trivially.
      if (signOpts.minSize !== undefined && signOpts.minSize > 0) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "bun-s3 adapter: `minSize` is not supported because Bun.s3 exposes presigned PUT URLs, which carry no size condition, not S3 POST policy fields. Reject small uploads at your application gateway, or omit `minSize`."
          )
        );
      }

      // Bun's presign signs only the `host` header. Its `type` option becomes
      // a `response-content-type` query parameter, which binds nothing on an
      // upload, so a presigned PUT can't enforce a Content-Type. Fail loud
      // rather than hand back a header the server never checks.
      if (signOpts.contentType !== undefined) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "bun-s3 adapter: `contentType` is not supported because Bun.s3 presigned PUT URLs sign only the host header, so the Content-Type can't be enforced. Omit `contentType`, or use the `s3()` or `s3Fetch()` adapter, which sign it."
          )
        );
      }

      const refusal =
        keyError(client, key) ?? expiresInError(signOpts.expiresIn);

      if (refusal) {
        return Promise.reject(refusal);
      }

      try {
        const url = client.presign(key, {
          expiresIn: signOpts.expiresIn,
          method: "PUT",
        });

        return Promise.resolve({ method: "PUT", url });
      } catch (error) {
        return Promise.reject(mapBunS3Error(error));
      }
    },
    async upload(key, body, options) {
      assertKey(key);

      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither) — Bun.s3 exposes no API for either.
      // The type travels as the Content-Type request header.
      assertHeaderSafeUploadOptions(PROVIDER_LABEL, {
        contentType: options?.contentType,
      });

      let contentType = options?.contentType;

      if (!contentType) {
        contentType = isString(body)
          ? "text/plain; charset=utf-8"
          : DEFAULT_CONTENT_TYPE;

        if (body instanceof Blob && body.type) {
          contentType = body.type;
        }
      }

      try {
        const size = await client.write(key, toWritableBody(body), {
          type: contentType,
        });

        try {
          const stat = await client.stat(key);

          return {
            contentType: stat.type || contentType,
            etag: stripEtag(stat.etag),
            key,
            lastModified: stat.lastModified.getTime(),
            size: stat.size,
          };
        } catch {
          return { contentType, key, size };
        }
      } catch (error) {
        throw mapBunS3Error(error);
      }
    },
    url(key, urlOpts) {
      const strategy = resolveUrlStrategy({
        expiresIn: urlOpts?.expiresIn,
        publicBaseUrl,
        responseContentDisposition: urlOpts?.responseContentDisposition,
        responseContentType: urlOpts?.responseContentType,
      });

      if (strategy === "public" && publicBaseUrl) {
        return Promise.resolve(joinPublicUrl(publicBaseUrl, key));
      }

      const expiresIn = urlOpts?.expiresIn ?? defaultUrlExpiresIn;
      const refusal = keyError(client, key) ?? expiresInError(expiresIn);

      if (refusal) {
        return Promise.reject(refusal);
      }

      try {
        return Promise.resolve(
          client.presign(key, {
            expiresIn,
            method: "GET",
            ...(urlOpts?.responseContentDisposition && {
              contentDisposition: urlOpts.responseContentDisposition,
            }),
            ...(urlOpts?.responseContentType && {
              type: urlOpts.responseContentType,
            }),
          })
        );
      } catch (error) {
        return Promise.reject(mapBunS3Error(error));
      }
    },
  };
};
