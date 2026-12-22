import type { S3Client } from "@aws-sdk/client-s3";
import type {
  R2Bucket,
  R2Object,
  R2ObjectBody,
} from "@cloudflare/workers-types";
import type { AwsClient } from "aws4fetch";

import type {
  Adapter,
  AdapterCapabilityDeclaration,
  Body,
  BulkError,
  DownloadOptions,
  FileInfo,
  SignUploadOptions,
  SignedUpload,
  StoredFile,
  UploadResult,
  UrlOptions,
} from "../index.js";
import {
  DEFAULT_URL_EXPIRES_IN,
  deleteManyWithFallback,
  joinPublicUrl,
  rangedSize,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import {
  FilesError,
  contentTypeUnsupported,
  dispositionUnsupported,
} from "../internal/errors.js";
import { isNumber, isString } from "../internal/is.js";
import { lazyS3Adapter, resolveS3Engine } from "../internal/s3-engine.js";
import type { S3FetchAdapter } from "../internal/s3-fetch.js";
import { s3FetchAdapter } from "../internal/s3-fetch.js";
import { createStoredFile } from "../internal/stored-file.js";
// Note: the s3 engine is *not* imported here. The aws-sdk HTTP path loads it
// via `lazyS3Adapter` on first use so that a Worker bundle on the binding or
// fetch paths never pulls in @aws-sdk/client-s3 (~500KB+).

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

// The Workers binding's `delete()` accepts at most 1000 keys per call.
const DELETE_BATCH_SIZE = 1000;

// The binding's `list()` throws above this, where the S3 API returns a
// 1000-key page and a cursor.
const MAX_LIST_LIMIT = 1000;

export interface R2HttpOptions {
  /** R2 bucket name. */
  bucket: string;
  /**
   * Cloudflare account ID. Falls back to `R2_ACCOUNT_ID` env var; required
   * if no env var is set — unless an explicit `endpoint` is passed, which
   * makes `accountId` unnecessary.
   */
  accountId?: string;
  /**
   * R2 access key ID. Falls back to `R2_ACCESS_KEY_ID` env var; required if
   * no env var is set.
   */
  accessKeyId?: string;
  /**
   * R2 secret access key. Falls back to `R2_SECRET_ACCESS_KEY` env var;
   * required if no env var is set.
   */
  secretAccessKey?: string;
  /**
   * Origin used to build URLs from `url()` — typically an `r2.dev`
   * subdomain or a custom domain bound to the bucket. When set, `url()`
   * returns `${publicBaseUrl}/${key}` and skips signing — unless the call
   * passes `expiresIn` or `responseContentDisposition`, which still presign.
   * When unset, `url()` returns a presigned GetObject URL (default expiry:
   * 1 hour).
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for a presigned `url()` when the call passes
   * no `expiresIn`. Defaults to 3600.
   */
  defaultUrlExpiresIn?: number;
  /**
   * Override the S3 API endpoint. Defaults to
   * `https://<accountId>.r2.cloudflarestorage.com`. Set it for jurisdiction
   * buckets, which live on their own hostnames (e.g.
   * `https://<accountId>.eu.r2.cloudflarestorage.com`), or to point the
   * adapter at an S3-compatible stand-in (MinIO, LocalStack) in tests.
   * When set, `accountId` is not required.
   */
  endpoint?: string;
  /**
   * Which HTTP engine backs the adapter.
   *
   * Defaults to `"aws-sdk"`, except on Cloudflare Workers (detected via
   * `navigator.userAgent === "Cloudflare-Workers"`, or the workerd-only
   * `WebSocketPair` global when `navigator` is disabled), where it defaults
   * to `"fetch"` — the aws-sdk engine's XML parsing needs `DOMParser`, which
   * workerd doesn't provide. A Worker that polyfills `DOMParser` keeps the
   * `"aws-sdk"` default. Note the `"fetch"` engine's narrower surface below
   * before relying on the default in a Worker.
   *
   * - `"aws-sdk"`: `@aws-sdk/client-s3` — the full surface,
   *   including multipart/resumable uploads, byte-level upload progress, and
   *   batched `deleteMany`. Requires the `@aws-sdk/*` optional peer
   *   dependencies. Loaded lazily on first use.
   * - `"fetch"`: SigV4-signed `fetch` via `aws4fetch` (~2.5 KB) — no
   *   `@aws-sdk/*` install needed, ideal for Workers and other edge
   *   runtimes. Covers upload, download (+ ranges), head, exists, delete,
   *   list (+ delimiter), server-side copy, presigned `url()`, and
   *   `signedUploadUrl()`. Trade-offs: `ReadableStream` bodies are buffered
   *   before the single PUT, `multipart`/`control` uploads throw, bulk
   *   deletes fan out per-key instead of batching, keys with `.`/`..`
   *   segments are rejected, and `raw` is an aws4fetch `AwsClient`.
   *
   * For a generic S3-compatible endpoint on the same engine, see
   * `s3Fetch()` from `files-sdk/s3-fetch`.
   */
  client?: "aws-sdk" | "fetch";
  /**
   * Override the `fetch` implementation used by the `"fetch"` client — for
   * tests, or runtimes that hand out a bound/instrumented fetch. Defaults to
   * `globalThis.fetch`. Ignored by the `"aws-sdk"` client.
   */
  fetch?: (request: Request) => Promise<Response>;
}

export interface R2BindingOptions {
  /**
   * Workers `R2Bucket` binding. Reads and writes go through the binding.
   *
   * The binding's `put()` needs to know an upload's length up front. Strings,
   * bytes, `Blob`s, and `File`s always work. A `ReadableStream` works only
   * when workerd knows its length: a `request.body` / `response.body` with a
   * `Content-Length`, or the readable side of a `FixedLengthStream`. workerd
   * rejects a stream of unknown length (one you built yourself, or a
   * `TransformStream`'s output), so wrap it in a `FixedLengthStream` or
   * buffer it first.
   */
  binding: R2Bucket;
  /**
   * R2 bucket name. Required for hybrid signing — it names the bucket in the
   * signed URL path that `url()` / `signedUploadUrl()` produce. Without it,
   * the HTTP credentials below are ignored and signing throws with guidance.
   */
  bucket?: string;
  /**
   * Origin used to build URLs from `url()` — typically an `r2.dev`
   * subdomain or a custom domain bound to the bucket. Without this (and
   * without HTTP credentials below), `url()` throws because a Workers
   * binding has no signing primitive. A `url()` that passes `expiresIn` or
   * `responseContentDisposition` skips it and signs through hybrid mode
   * (or throws without HTTP credentials).
   */
  publicBaseUrl?: string;
  /**
   * Hybrid mode: Cloudflare account ID, used alongside `accessKeyId` +
   * `secretAccessKey` so `url()` and `signedUploadUrl()` can fall back to
   * an S3-compatible SigV4 signer (aws4fetch — no `@aws-sdk/*` install
   * needed) instead of throwing. Reads and writes still go through the
   * binding so they stay intra-Worker (no egress fees). Useful for Workers
   * that need browser-facing presigned URLs without giving up the binding's
   * I/O performance. An explicit `endpoint` can stand in for `accountId`,
   * which only feeds the default signing hostname.
   */
  accountId?: string;
  /** Hybrid mode: R2 access key ID. See `accountId`. */
  accessKeyId?: string;
  /** Hybrid mode: R2 secret access key. See `accountId`. */
  secretAccessKey?: string;
  /**
   * Default expiry, in seconds, for `url()` when it signs through hybrid
   * mode and the call passes no `expiresIn`. Defaults to 3600.
   */
  defaultUrlExpiresIn?: number;
  /**
   * Hybrid mode: override the S3 API endpoint used for signing. Defaults to
   * `https://<accountId>.r2.cloudflarestorage.com`. Set it for jurisdiction
   * buckets, which live on their own hostnames (e.g.
   * `https://<accountId>.eu.r2.cloudflarestorage.com`). When set,
   * `accountId` is not required for hybrid signing.
   */
  endpoint?: string;
}

export type R2AdapterOptions = R2BindingOptions | R2HttpOptions;

export type R2Adapter = Adapter<S3Client | R2Bucket | AwsClient>;

// Copy exactly the viewed bytes into a fresh, tight ArrayBuffer.
const copyToArrayBuffer = (view: ArrayBufferView): ArrayBuffer => {
  const copy = new Uint8Array(view.byteLength);
  copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));

  return copy.buffer;
};

const normalizeForR2 = async (
  body: Body,
  contentTypeHint?: string
): Promise<{
  data: ArrayBuffer | ReadableStream<Uint8Array> | string;
  contentType: string;
  contentLength?: number;
}> => {
  if (isString(body)) {
    return {
      contentLength: new TextEncoder().encode(body).byteLength,
      contentType: contentTypeHint ?? "text/plain; charset=utf-8",
      data: body,
    };
  }

  if (body instanceof ArrayBuffer) {
    return {
      contentLength: body.byteLength,
      contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
      data: body,
    };
  }

  if (ArrayBuffer.isView(body)) {
    const buf = copyToArrayBuffer(body);

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
      data: buf,
    };
  }

  if (body instanceof Blob) {
    const buf = await body.arrayBuffer();

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? (body.type || DEFAULT_CONTENT_TYPE),
      data: buf,
    };
  }

  // Passed through as-is: the binding accepts a stream only when workerd
  // knows its length (a request/response body or a FixedLengthStream) and
  // rejects one of unknown length. Documented on `R2BindingOptions.binding`.
  return {
    contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
    data: body,
  };
};

/** An R2 object's metadata — what `head()` and each `list()` item return. */
const r2ObjectInfo = (obj: R2Object): FileInfo => ({
  contentType: obj.httpMetadata?.contentType ?? DEFAULT_CONTENT_TYPE,
  etag: obj.etag,
  key: obj.key,
  lastModified: obj.uploaded.getTime(),
  metadata: obj.customMetadata,
  size: obj.size,
});

const r2ObjectToStoredFile = (
  obj: R2Object | R2ObjectBody,
  downloadOpts?: DownloadOptions
): StoredFile => {
  const range = downloadOpts?.range;

  const meta = {
    ...r2ObjectInfo(obj),
    // `obj.size` is the full object size even on a ranged get; the body holds
    // only the slice, so report the slice length to match.
    size: range ? rangedSize(obj.size, range) : obj.size,
  };

  if ("body" in obj && obj.body) {
    if (downloadOpts?.as === "stream") {
      // workers-types declares the body as its own `ReadableStream`, which TS
      // considers unrelated to the platform one the SDK speaks; both agree on
      // the async-iterable surface.
      const body: AsyncIterable<Uint8Array> = obj.body;
      // SAFETY: the same platform class (see above); only its declared type
      // differs.
      const stream = body as ReadableStream<Uint8Array>;

      return createStoredFile(meta, { factory: () => stream, kind: "stream" });
    }

    return createStoredFile(meta, {
      factory: async () => new Uint8Array(await obj.arrayBuffer()),
      kind: "lazy",
    });
  }

  // An `R2ObjectBody` always carries a body; defend against a get() result
  // without one by reading it as empty rather than throwing or hanging.
  return createStoredFile(meta, { data: new Uint8Array(), kind: "buffer" });
};

// R2 binding errors are classified by their numeric R2 code. workerd throws a
// plain `Error` whose message ends with it ("get: The requested range is not
// satisfiable (10039)"); the `R2Error` shape workers-types declares carries
// it as a `code` property (and a `name`) instead, so both are read.
// See https://developers.cloudflare.com/r2/api/error-codes/ for the published
// code list. We classify the common ones; unknowns fall through to "Provider"
// so callers can still distinguish failures from success.
const R2_MESSAGE_CODE = /\((?<code>\d+)\)$/u;

/** The fields an R2 binding error carries (see the published code list). */
interface R2BindingErrorFields {
  code?: number;
  message?: string;
  name?: string;
}

// 10006 NoSuchBucket, 10007 NoSuchKey, 10024 NoSuchUpload (all 404).
const R2_NOT_FOUND_CODES: ReadonlySet<number> = new Set([
  10_006, 10_007, 10_024,
]);

// 10002 Unauthorized (401); 10003 AccessDenied, 10018 ExpiredRequest,
// 10035 SignatureDoesNotMatch (403).
const R2_UNAUTHORIZED_CODES: ReadonlySet<number> = new Set([
  10_002, 10_003, 10_018, 10_035,
]);

// 10031 PreconditionFailed (412), 10008 BucketNotEmpty (409).
const R2_CONFLICT_CODES: ReadonlySet<number> = new Set([10_008, 10_031]);

// 10039 InvalidRange (416): a range that starts past the end of the object.
const R2_INVALID_RANGE_CODE = 10_039;

const r2ErrorCode = (
  e: R2BindingErrorFields | null | undefined,
  message: string
): number =>
  isNumber(e?.code)
    ? e.code
    : Number(R2_MESSAGE_CODE.exec(message)?.groups?.code ?? 0);

const mapR2Error = (cause: unknown): FilesError => {
  if (cause instanceof FilesError) {
    return cause;
  }

  // SAFETY: every field is read optionally; a thrown value that is not a
  // binding error (or not even an object) yields no name/code and falls back
  // to its own Error message.
  const e = cause as R2BindingErrorFields | null | undefined;
  const name = e?.name ?? "";

  const message =
    e?.message ?? (cause instanceof Error ? cause.message : String(cause));

  const code = r2ErrorCode(e, message);

  if (
    name.includes("NotFound") ||
    name.includes("NoSuch") ||
    R2_NOT_FOUND_CODES.has(code)
  ) {
    return new FilesError("NotFound", message, cause);
  }

  if (name.includes("Precondition") || R2_CONFLICT_CODES.has(code)) {
    return new FilesError("Conflict", message, cause);
  }

  if (
    name.includes("Forbidden") ||
    name.includes("Unauthorized") ||
    R2_UNAUTHORIZED_CODES.has(code)
  ) {
    return new FilesError("Unauthorized", message, cause);
  }

  // A provider answer, so still `Provider`, but reissuing the same range can
  // only fail the same way, so `retries` must not.
  if (name.includes("InvalidRange") || code === R2_INVALID_RANGE_CODE) {
    return new FilesError("Provider", message, cause, { permanent: true });
  }

  return new FilesError("Provider", message, cause);
};

// R2 does not implement the S3 `POST Object` API, so it has no
// `content-length-range` policy. The inner s3 adapter routes `maxSize`
// through `createPresignedPost`, which yields a multipart/form-data POST
// that R2 rejects with `501 Not Implemented`. Reject it up front with the
// same honest-API stance Azure and Supabase take rather than hand back a
// URL that fails at upload time. A positive `minSize` needs the same policy,
// so it fails closed too (`0` asks for nothing). See
// https://developers.cloudflare.com/r2/api/s3/api/ (no `POST Object`).
const assertNoSizeLimits = (signOpts: SignUploadOptions): void => {
  if (signOpts.maxSize !== undefined) {
    throw new FilesError(
      "Unsupported",
      "r2: `maxSize` is not supported. Cloudflare R2 does not implement the S3 POST Object API, so it has no server-enforced upload size limit equivalent to S3's content-length-range policy. Enforce the limit at your application gateway before issuing the URL, or omit `maxSize` and accept the unbounded presigned PUT."
    );
  }

  if (signOpts.minSize !== undefined && signOpts.minSize > 0) {
    throw new FilesError(
      "Unsupported",
      "r2: `minSize` is not supported. Cloudflare R2 does not implement the S3 POST Object API, so a presigned PUT has no server-enforced minimum size. Reject small uploads at your application gateway, or omit `minSize`."
    );
  }
};

/**
 * The signed-upload declaration of the engine (or hybrid signer) underneath,
 * with `maxSize` forced off: every mode runs {@link assertNoSizeLimits} first, so
 * R2 never enforces one whatever that engine could do on another endpoint.
 */
const withoutMaxSize = (
  declared: AdapterCapabilityDeclaration["signedUpload"]
): NonNullable<AdapterCapabilityDeclaration["signedUpload"]> => ({
  ...declared,
  maxSize: false,
  supported: declared?.supported === true,
});

const r2FromBinding = (opts: R2BindingOptions): R2Adapter => {
  const bucket = opts.binding;
  const { publicBaseUrl } = opts;

  const defaultUrlExpiresIn =
    opts.defaultUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  // Hybrid mode: when full HTTP creds are passed alongside the binding, an
  // aws4fetch-backed signer handles the URL surface. Reads and writes still
  // go through the binding — only signing delegates. Pure Web Crypto, so a
  // hybrid Worker needs no `@aws-sdk/*` packages at all.
  const httpBucket = opts.bucket;

  // An explicit `endpoint` stands in for `accountId`, which only ever feeds
  // the default signing hostname.
  const signerEndpoint =
    opts.endpoint ??
    (opts.accountId
      ? `https://${opts.accountId}.r2.cloudflarestorage.com`
      : undefined);

  const hybrid =
    // oxlint-disable-next-line sonarjs/expression-complexity -- the inline && chain is what narrows each opt to a non-undefined string inside the branch; extracting the guard loses that narrowing
    signerEndpoint && opts.accessKeyId && opts.secretAccessKey && httpBucket
      ? s3FetchAdapter({
          accessKeyId: opts.accessKeyId,
          bucket: httpBucket,
          endpoint: signerEndpoint,
          forcePathStyle: true,
          name: "r2-hybrid-signer",
          providerLabel: "R2 error",
          region: "auto",
          secretAccessKey: opts.secretAccessKey,
        })
      : null;

  const getSigner = (): S3FetchAdapter => {
    if (!hybrid) {
      throw new FilesError(
        "Unsupported",
        "r2 binding: signing requires either `publicBaseUrl` (for url()) or HTTP credentials (`accountId` or `endpoint`, plus `accessKeyId`, `secretAccessKey`, `bucket`) for presigned URLs. See https://developers.cloudflare.com/r2/api/s3/tokens/."
      );
    }

    return hybrid;
  };

  return {
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      // R2 event notifications, delivered to a Queue.
      events: { format: "r2" },
      metadata: true,
      // A plain `url(key)` returns the permanent `publicBaseUrl` link when one
      // is configured; an explicit `expiresIn` signs in hybrid mode and is
      // refused without it.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // Bindings have no server-side copy — `copy()` streams get→put.
      serverSideCopy: false,
      // Like `url()`, `signedUploadUrl()` signs only in hybrid mode, through
      // the aws4fetch signer (a presigned PUT binding `Content-Type`).
      signedUpload: hybrid
        ? withoutMaxSize(hybrid.capabilities?.signedUpload)
        : { supported: false },
      // A Workers binding can't sign on its own: `url()` signs only in hybrid
      // mode (HTTP credentials also passed), which inherits the SigV4 signer's
      // one-week ceiling; a bare `publicBaseUrl` is a permanent public link,
      // not a signed one.
      signedUrl: hybrid?.capabilities?.signedUrl ?? { supported: false },
    },
    async copy(from, to) {
      // R2 bindings have no server-side copy, so this is a read-then-write.
      // Stream the body straight through `put` instead of buffering the whole
      // object — multi-GB copies would otherwise blow past the Worker's
      // memory limit. Source and destination are not atomic; concurrent
      // mutations to `from` between the get and put are not detected.
      let obj: Awaited<ReturnType<typeof bucket.get>>;

      try {
        obj = await bucket.get(from);
      } catch (error) {
        throw mapR2Error(error);
      }

      if (!obj) {
        throw new FilesError("NotFound", `Object not found: ${from}`);
      }

      try {
        await bucket.put(to, obj.body, {
          customMetadata: obj.customMetadata,
          httpMetadata: obj.httpMetadata,
        });
      } catch (error) {
        throw mapR2Error(error);
      }
    },
    async delete(key) {
      try {
        await bucket.delete(key);
      } catch (error) {
        throw mapR2Error(error);
      }
    },
    async deleteMany(keys, deleteOpts) {
      if (keys.length === 0) {
        return { results: [] };
      }

      if (deleteOpts?.stopOnError) {
        return deleteManyWithFallback(
          keys,
          (key) => bucket.delete(key),
          deleteOpts,
          mapR2Error
        );
      }

      // The binding only reports that a whole call failed, so a failure is
      // mapped onto every key in its batch.
      const results: string[] = [];
      const errors: BulkError[] = [];

      for (let start = 0; start < keys.length; start += DELETE_BATCH_SIZE) {
        const batch = keys.slice(start, start + DELETE_BATCH_SIZE);

        try {
          // A repeated key only needs deleting once, so the binding gets each
          // key once; every occurrence is still reported in `results`.
          // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- batches go one at a time so a large delete doesn't fan out into many concurrent calls
          await bucket.delete([...new Set(batch)]);
          results.push(...batch);
        } catch (error) {
          const mapped = mapR2Error(error);

          for (const key of batch) {
            errors.push({ error: mapped, key });
          }
        }
      }

      return { ...(errors.length > 0 && { errors }), results };
    },
    async download(key, downloadOpts) {
      const range = downloadOpts?.range;

      // R2's binding takes a native range option (offset + optional length);
      // an omitted `end` becomes an open-ended read from `offset`.
      const getOpts = range
        ? {
            range: {
              offset: range.start,
              ...(range.end !== undefined && {
                length: range.end - range.start + 1,
              }),
            },
          }
        : undefined;

      let obj: Awaited<ReturnType<typeof bucket.get>>;

      try {
        obj = await bucket.get(key, getOpts);
      } catch (error) {
        throw mapR2Error(error);
      }

      if (!obj) {
        throw new FilesError("NotFound", `Object not found: ${key}`);
      }

      return r2ObjectToStoredFile(obj, downloadOpts);
    },
    async exists(key) {
      // R2's binding `head()` returns null for a missing object on the happy
      // path, but the runtime can also throw on transport-level failures that
      // the mapper classifies as NotFound — handle both.
      try {
        return (await bucket.head(key)) !== null;
      } catch (error) {
        const mapped = mapR2Error(error);

        if (mapped.code === "NotFound") {
          return false;
        }

        throw mapped;
      }
    },
    async head(key) {
      let obj: Awaited<ReturnType<typeof bucket.head>>;

      try {
        obj = await bucket.head(key);
      } catch (error) {
        throw mapR2Error(error);
      }

      if (!obj) {
        throw new FilesError("NotFound", `Object not found: ${key}`);
      }

      return r2ObjectInfo(obj);
    },
    async list(options) {
      let result: Awaited<ReturnType<typeof bucket.list>>;

      try {
        result = await bucket.list({
          ...(options?.prefix && { prefix: options.prefix }),
          ...(options?.limit !== undefined && {
            limit: Math.min(options.limit, MAX_LIST_LIMIT),
          }),
          ...(options?.cursor && { cursor: options.cursor }),
          ...(options?.delimiter && { delimiter: options.delimiter }),
          // R2 omits httpMetadata/customMetadata from list() results unless
          // explicitly requested, which would leave every item's
          // `contentType` at the octet-stream default. Requesting them makes list() report
          // the stored content type and metadata, matching head().
          include: ["httpMetadata", "customMetadata"],
        });
      } catch (error) {
        throw mapR2Error(error);
      }

      return {
        cursor: result.truncated ? result.cursor : undefined,
        items: result.objects.map(r2ObjectInfo),
        ...(result.delimitedPrefixes?.length && {
          prefixes: result.delimitedPrefixes,
        }),
      };
    },
    name: "r2-binding",
    raw: bucket,
    // `async` so misconfiguration (no hybrid creds) rejects instead of
    // throwing synchronously — direct adapter callers attach `.catch` after.
    async signedUploadUrl(
      key,
      signOpts: SignUploadOptions
    ): Promise<SignedUpload> {
      // getSigner() first: a binding without HTTP creds can't sign at all,
      // which is the more fundamental thing to fix than `maxSize`.
      const signer = getSigner();
      assertNoSizeLimits(signOpts);

      return await signer.signedUploadUrl(key, signOpts);
    },
    async upload(key, body, options) {
      const { data, contentType, contentLength } = await normalizeForR2(
        body,
        options?.contentType
      );

      try {
        // SAFETY: `data` is a string, an ArrayBuffer, or the platform
        // `ReadableStream` — all accepted by `put`; only the stream's declared
        // type (DOM vs workers-types) differs.
        const value = data as Parameters<typeof bucket.put>[1];

        const result = await bucket.put(key, value, {
          httpMetadata: {
            contentType,
            ...(options?.cacheControl && {
              cacheControl: options.cacheControl,
            }),
          },
          ...(options?.metadata && { customMetadata: options.metadata }),
        });

        return {
          contentType,
          etag: result?.etag,
          key,
          lastModified: result?.uploaded?.getTime(),
          size: result?.size ?? contentLength ?? 0,
        } satisfies UploadResult;
      } catch (error) {
        throw mapR2Error(error);
      }
    },
    // `async` so misconfiguration rejects instead of throwing synchronously —
    // direct adapter callers attach `.catch` after; every other method here
    // already rejects.
    async url(key, urlOpts: UrlOptions = {}): Promise<string> {
      // `responseContentDisposition`, `responseContentType` (which `Files`
      // only lets through when hybrid signing is configured), and an explicit
      // `expiresIn` all require signing — bypass the publicBaseUrl path and route through hybrid
      // signing if available. No hybrid? Fail rather than silently dropping
      // the security ask or handing back a link that never expires.
      const wantsDisposition = Boolean(urlOpts.responseContentDisposition);
      const wantsExpiry = urlOpts.expiresIn !== undefined;
      const wantsContentType = urlOpts.responseContentType !== undefined;

      if (wantsDisposition && !hybrid) {
        throw dispositionUnsupported(
          "r2 binding: `responseContentDisposition` requires signing, which a Workers binding cannot do alone. Pass HTTP credentials (`accountId` + `accessKeyId` + `secretAccessKey` + `bucket`) to enable hybrid signing."
        );
      }

      if (wantsContentType && !hybrid) {
        throw contentTypeUnsupported(
          "r2 binding: `responseContentType` requires signing, which a Workers binding cannot do alone. Pass HTTP credentials (`accountId` + `accessKeyId` + `secretAccessKey` + `bucket`) to enable hybrid signing."
        );
      }

      if (wantsExpiry && !hybrid) {
        throw new FilesError(
          "Unsupported",
          "r2 binding: an expiring url() (`expiresIn`) requires signing, which a Workers binding cannot do alone. Pass HTTP credentials (`accountId` + `accessKeyId` + `secretAccessKey` + `bucket`) to enable hybrid signing."
        );
      }

      // Order: explicit `publicBaseUrl` wins (cheapest, no network call) —
      // unless the caller asked for `responseContentDisposition`,
      // `responseContentType`, or an explicit `expiresIn`, which force
      // signing. After that, hybrid HTTP creds let url() sign. Without
      // either, fail with guidance.
      if (
        publicBaseUrl &&
        !wantsDisposition &&
        !wantsContentType &&
        !wantsExpiry
      ) {
        return joinPublicUrl(publicBaseUrl, key);
      }

      if (hybrid) {
        return await hybrid.url(key, {
          expiresIn: urlOpts.expiresIn ?? defaultUrlExpiresIn,
          ...(urlOpts.responseContentDisposition && {
            responseContentDisposition: urlOpts.responseContentDisposition,
          }),
          ...(wantsContentType && {
            responseContentType: urlOpts.responseContentType,
          }),
        });
      }

      throw new FilesError(
        "Unsupported",
        "r2 binding: url() requires either `publicBaseUrl` (e.g. an r2.dev or custom domain bound to the bucket) or HTTP credentials for presigned URLs. See https://developers.cloudflare.com/r2/buckets/public-buckets/."
      );
    },
  };
};

const r2FromHttp = (opts: R2HttpOptions): R2Adapter => {
  const accountId = opts.accountId ?? readEnv("R2_ACCOUNT_ID");
  const accessKeyId = opts.accessKeyId ?? readEnv("R2_ACCESS_KEY_ID");

  const secretAccessKey =
    opts.secretAccessKey ?? readEnv("R2_SECRET_ACCESS_KEY");

  // `accountId` only ever feeds the default endpoint, so an explicit
  // `endpoint` makes it unnecessary (e.g. MinIO/LocalStack stand-ins).
  const endpoint =
    opts.endpoint ??
    (accountId ? `https://${accountId}.r2.cloudflarestorage.com` : undefined);

  if (!endpoint) {
    throw new FilesError(
      "Invalid",
      "r2 adapter: missing accountId. Pass `accountId`, set R2_ACCOUNT_ID, or pass an explicit `endpoint`."
    );
  }

  if (!(accessKeyId && secretAccessKey)) {
    throw new FilesError(
      "Invalid",
      "r2 adapter: missing credentials. Pass `accessKeyId` + `secretAccessKey` or set R2_ACCESS_KEY_ID + R2_SECRET_ACCESS_KEY."
    );
  }

  const client = resolveS3Engine(opts.client);

  // The lightweight engine: aws4fetch-signed fetch, no @aws-sdk/* anywhere.
  // The only R2-specific bit layered on top is the friendlier `maxSize`
  // rejection (the shared core fails closed too, but without the R2 context).
  if (client === "fetch") {
    const inner = s3FetchAdapter({
      accessKeyId,
      bucket: opts.bucket,
      ...(opts.defaultUrlExpiresIn !== undefined && {
        defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
      }),
      endpoint,
      ...(opts.fetch && { fetch: opts.fetch }),
      forcePathStyle: true,
      name: "r2-http-fetch",
      providerLabel: "R2 error",
      ...(opts.publicBaseUrl && { publicBaseUrl: opts.publicBaseUrl }),
      region: "auto",
      secretAccessKey,
    });

    return {
      ...inner,
      capabilities: {
        ...inner.capabilities,
        events: { format: "r2" },
        signedUpload: withoutMaxSize(inner.capabilities?.signedUpload),
      },
      // `async` so the `maxSize` rejection is a rejected promise, matching
      // binding mode and every other adapter method.
      async signedUploadUrl(key, signOpts) {
        assertNoSizeLimits(signOpts);

        return await inner.signedUploadUrl(key, signOpts);
      },
    };
  }

  // The s3 adapter is loaded lazily via dynamic import — every method on
  // the returned proxy `await`s the inner instance, and the import is
  // memoized after the first hit. The trade-off vs. a static import: a
  // Worker bundle that imports `files-sdk/r2` but only uses the binding
  // path never includes @aws-sdk/client-s3. The cost is one extra
  // microtask on first call and a `raw` getter that returns `undefined`
  // until the import resolves (call any method first to force the load).
  const inner = lazyS3Adapter(
    {
      bucket: opts.bucket,
      credentials: { accessKeyId, secretAccessKey },
      defaultProviderMessage: "R2 error",
      ...(opts.defaultUrlExpiresIn !== undefined && {
        defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
      }),
      endpoint,
      forcePathStyle: true,
      ...(opts.publicBaseUrl && { publicBaseUrl: opts.publicBaseUrl }),
      region: "auto",
    },
    "r2-http"
  );

  return {
    ...inner,
    // The aws-sdk engine could enforce `maxSize` with a presigned POST, but R2
    // has no POST Object API, so `signedUploadUrl()` rejects it up front.
    capabilities: {
      ...inner.capabilities,
      // R2 event notifications, delivered to a Queue.
      events: { format: "r2" },
      signedUpload: withoutMaxSize(inner.capabilities?.signedUpload),
    },
    // Spreading snapshots the lazy `raw` getter as `undefined`; re-bind it.
    get raw(): S3Client {
      return inner.raw;
    },
    // `async` so the `maxSize` rejection is a rejected promise, matching
    // binding mode and every other adapter method.
    async signedUploadUrl(key, signOpts) {
      // Reject before loading the inner s3 adapter — `maxSize` is
      // unsupported on R2 regardless of whether the import has resolved.
      assertNoSizeLimits(signOpts);

      return await inner.signedUploadUrl(key, signOpts);
    },
  };
};

export const r2 = (opts: R2AdapterOptions): R2Adapter => {
  if ("binding" in opts && opts.binding) {
    return r2FromBinding(opts);
  }

  // SAFETY: the union is discriminated by `binding`; an options object that
  // carries no usable binding is the HTTP form, which validates its own
  // `bucket` / credentials.
  return r2FromHttp(opts as R2HttpOptions);
};

// Re-export R2 type so consumers don't need to import workers-types directly.
export type { R2Bucket } from "@cloudflare/workers-types";
