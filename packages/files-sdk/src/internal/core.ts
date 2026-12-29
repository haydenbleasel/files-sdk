// Shared building blocks for adapter authors.
//
// Adapters duplicate a small set of helpers — body normalization, URL
// joining, expiry defaults, the public-vs-sign precedence rule, and the
// error-mapping scaffold. Centralizing them here cuts ~50 lines per new
// adapter and codifies the security-relevant invariants (notably "asking
// for `responseContentDisposition` forces signing") in one place.

import type {
  Body,
  BulkError,
  BulkOptions,
  ByteRange,
  DeleteManyOptions,
  DeleteManyResult,
  MultipartOptions,
} from "../index.js";
import { FilesError } from "./errors.js";
import type { ProviderFilesErrorCode } from "./errors.js";
import { classifyHttpStatus } from "./http-status.js";
import { isObject, isString } from "./is.js";
import { abortError } from "./retry.js";

// =============================================================================
// URL helpers
// =============================================================================

/**
 * Default expiry, in seconds, for adapter `url()` and signed-upload helpers
 * when neither a per-call `expiresIn` nor an adapter-level
 * `defaultUrlExpiresIn` is set. 1 hour: long enough for normal browser
 * flows, short enough that an accidentally-leaked URL stops working before
 * the day is out.
 */
export const DEFAULT_URL_EXPIRES_IN = 3600;

/**
 * Whether a key has a `.` or `..` path segment. URL parsing resolves those even
 * in a percent-encoded path, so `a/../b.txt` in a request URL addresses `b.txt`
 * and `../x` leaves the bucket. An adapter that puts keys in URLs refuses them.
 */
export const hasDotSegment = (key: string): boolean =>
  key.split("/").some((segment) => segment === "." || segment === "..");

const RAW_KEY_PROBE_PREFIX = "/key/";
const RAW_KEY_PROBE_BASE = "https://raw-key.invalid";

/**
 * Whether a key still names itself once it is put, unencoded, at the end of a
 * URL path and the URL is parsed. Some provider SDKs build request or signed
 * URLs that way, and parsing then rewrites the key: a `#` starts a fragment
 * and a `?` a query, `\` becomes `/`, tabs and newlines are dropped, trailing
 * spaces and control characters are trimmed, and `.` / `..` segments are
 * resolved (`../x` even leaves the path the key was put under). A `%` never
 * survives either: a server that decodes the path reads `%41` as `A`, and a
 * lone `%` is a malformed escape. An adapter stuck with such an SDK refuses
 * the keys this returns `false` for instead of addressing a different object.
 */
export const survivesRawUrlPath = (key: string): boolean =>
  // Without a `%` in the key, every escape in the parsed path came from URL
  // encoding, so decoding it gives back exactly what the URL still names.
  !key.includes("%") &&
  decodeURIComponent(
    new URL(`${RAW_KEY_PROBE_PREFIX}${key}`, RAW_KEY_PROBE_BASE).pathname
  ) === `${RAW_KEY_PROBE_PREFIX}${key}`;

/**
 * Concatenate a public base URL with a key. Tolerates a single trailing
 * slash on the base. The key is URL-encoded so it's safe to embed in a URL path.
 * Pass raw keys — this function handles encoding. Passing a pre-encoded key
 * causes double-encoding (e.g. `%20` becomes `%2520`).
 */
export const joinPublicUrl = (base: string, key: string): string => {
  const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;

  const path = key
    .split("/")
    .map((segment) => {
      if (segment === ".") {
        return "%252E";
      }

      if (segment === "..") {
        return "%252E%252E";
      }

      return encodeURIComponent(segment);
    })
    .join("/");

  return `${trimmed}/${path}`;
};

export interface UrlStrategyInput {
  publicBaseUrl?: string;
  responseContentDisposition?: string;
  responseContentType?: string;
  /** The caller's explicit `expiresIn`, if any — not the adapter default. */
  expiresIn?: number;
}

/**
 * Resolve which path `url()` should take when the adapter has both a
 * `publicBaseUrl` (unsigned, permanent) and a signing primitive available.
 *
 * - `"public"` — return `${publicBaseUrl}/${key}` unsigned.
 * - `"sign"` — mint a presigned/SAS URL.
 *
 * `responseContentDisposition` always forces `"sign"`, even when
 * `publicBaseUrl` is configured: a permanent CDN URL has no signature in
 * which to bind the override, and silently dropping the override is a
 * stored-XSS regression on user-uploaded HTML/SVG. The override wins.
 * `responseContentType` forces `"sign"` for the same reason: only a
 * signature can carry it.
 *
 * An explicit `expiresIn` forces `"sign"` too: a caller who asks for a link
 * that expires gets one, rather than a permanent CDN URL that silently
 * ignores the request.
 *
 * Adapters with three or more URL strategies (e.g. Supabase's
 * public/getPublicUrl/signed split, R2's binding/hybrid/throw split) keep
 * their own logic — this helper is for the common two-state case.
 */
export const resolveUrlStrategy = (
  input: UrlStrategyInput
): "public" | "sign" => {
  if (
    input.publicBaseUrl &&
    !input.responseContentDisposition &&
    input.responseContentType === undefined &&
    input.expiresIn === undefined
  ) {
    return "public";
  }

  return "sign";
};

// =============================================================================
// Range helpers
// =============================================================================
//
// Shared by the adapters that honor `DownloadOptions.range`. The SDK validates
// the range shape centrally (see `Files.#assertRangeSupported`), so these
// helpers can trust `start`/`end` are sane integers with `end >= start`.

/**
 * Render a {@link ByteRange} as an HTTP `Range` header value — `bytes=0-99`,
 * or `bytes=100-` when no `end` was given (read to EOF). Suitable for the S3
 * `Range` request parameter and for any `fetch`-based adapter's headers.
 */
export const httpRangeHeader = (range: ByteRange): string =>
  `bytes=${range.start}-${range.end ?? ""}`;

/**
 * Number of bytes a range covers against a known full object size, clamped so
 * an `end` past EOF (or a `start` at/after EOF) can't report a negative or
 * oversized length. Used by the stream paths, which surface a `size` up front
 * without reading the body.
 */
export const rangedSize = (fullSize: number, range: ByteRange): number => {
  const lastByte =
    range.end === undefined ? fullSize - 1 : Math.min(range.end, fullSize - 1);

  return Math.max(0, lastByte - range.start + 1);
};

/**
 * Headers carrying an HTTP `Range` request for `range`, or `undefined` when no
 * range was asked for. Spread into a `fetch` init (or any SDK that forwards
 * request headers).
 */
export const rangeRequestHeaders = (
  range: ByteRange | undefined
): { Range: string } | undefined =>
  range ? { Range: httpRangeHeader(range) } : undefined;

/**
 * Size to report for a streamed, ranged fetch. Prefers the `Content-Length` of
 * the `206` response (the exact slice length the server sent), falling back to
 * computing it from the known full object size when the header is absent.
 */
export const rangedResponseSize = (
  contentLength: string | null,
  fullSize: number,
  range: ByteRange
): number =>
  contentLength ? Number(contentLength) : rangedSize(fullSize, range);

/**
 * Whether a provider error is `416 Range Not Satisfiable` (`InvalidRange` on
 * S3 and Azure): a `range` that starts at or past the end of the object.
 */
const isUnsatisfiableRange = (
  code: string | undefined,
  status: number | undefined
): boolean => code === "InvalidRange" || status === 416;

/**
 * The error for a `range` that starts at or past the end of the object. The
 * call asks for bytes that don't exist, so it is `Invalid` whether the provider
 * refused it (`cause`) or answered with nothing.
 */
// oxlint-disable-next-line anti-slop/no-unknown-parameters -- `cause` is whatever the provider threw
export const unsatisfiableRange = (
  cause?: unknown,
  message = "range starts past the end of the object"
): FilesError => new FilesError("Invalid", message, cause);

/**
 * {@link rangedSize} for a stream that opens lazily: a range past the end is
 * refused here, where the caller sees it, since the provider's own refusal
 * would only surface once the stream is read.
 */
export const streamedRangeSize = (
  fullSize: number,
  range: ByteRange
): number => {
  if (range.start >= fullSize) {
    throw unsatisfiableRange();
  }

  return rangedSize(fullSize, range);
};

/** Throw {@link unsatisfiableRange} for a `fetch` answered with a `416`. */
export const assertRangeSatisfiable = (
  status: number,
  providerLabel: string
): void => {
  if (status === 416) {
    throw unsatisfiableRange(
      undefined,
      `${providerLabel}: range starts past the end of the object`
    );
  }
};

/**
 * Confirm a response to a ranged request actually returned the slice
 * (`206 Partial Content`) rather than the whole object (`200`, what a server
 * sends when it ignores `Range`). Throws so a caller asking for a slice never
 * silently receives — and pays to transfer — the entire object.
 *
 * Only for adapters fetching an arbitrary URL (CDN / presigned / temporary
 * link), where range support isn't guaranteed. Provider-native range APIs
 * (S3, GCS, Azure, the Graph/Drive content endpoints, the R2 binding) honor it
 * by contract and skip this check.
 */
export const assertRangeHonored = (
  status: number,
  providerLabel: string
): void => {
  if (status !== 206) {
    // `permanent`: this throws from inside the retryable adapter call, but a
    // host that ignores Range will ignore it on every retry too — re-issuing
    // the GET just re-transfers the whole object with backoff in between.
    throw new FilesError(
      "Provider",
      `${providerLabel}: the server ignored the requested byte range (HTTP ${status}, expected 206 Partial Content). The object's host does not support range requests.`,
      undefined,
      { permanent: true }
    );
  }
};

/**
 * {@link assertRangeHonored} for a `fetch` response. When the range was ignored
 * the whole object is still on its way, so the body is cancelled before the
 * error surfaces: nobody will read it, and left open it would keep its
 * connection (and buffered bytes) until garbage collection.
 */
export const assertResponseRangeHonored = async (
  res: Response,
  providerLabel: string
): Promise<void> => {
  try {
    assertRangeHonored(res.status, providerLabel);
  } catch (error) {
    await res.body?.cancel();
    throw error;
  }
};

/**
 * Guard for folder-based providers that only understand `/` as a path
 * separator (the SaaS stores: Vercel Blob, Netlify Blobs, Supabase, Dropbox,
 * Box, OneDrive). They declare `delimiter: "slash"`, which the `Files` wrapper
 * already gates on; this is the adapter's own check, for direct callers, so
 * anything else is rejected loudly rather than silently treated as `/`.
 */
export const assertSlashDelimiter = (
  providerLabel: string,
  delimiter: string
): void => {
  if (delimiter !== "/") {
    // `permanent`: a validation failure inside the retryable adapter call —
    // the delimiter won't become supported on a retry.
    throw new FilesError(
      "Unsupported",
      `${providerLabel}: only supports the "/" delimiter for folder listing`
    );
  }
};

// =============================================================================
// Body normalization
// =============================================================================

export interface NormalizedBody {
  /**
   * The body as either a fully-buffered `Uint8Array` (when the source had a
   * known length) or a `ReadableStream<Uint8Array>` (when it didn't).
   * Adapters whose SDK accepts neither shape natively (Node `Buffer`,
   * `ArrayBuffer`, Node `Readable`) should convert this themselves —
   * branching on `data instanceof ReadableStream` is one line each.
   */
  data: Uint8Array | ReadableStream<Uint8Array>;
  contentType: string;
  /**
   * Bytes the adapter can declare up-front. Absent when the body is a
   * `ReadableStream` of unknown length — in that case, adapters that need a
   * size in their response (`UploadResult.size`) typically do a follow-up
   * `head()` after upload to surface the authoritative value.
   */
  contentLength?: number;
}

/**
 * What an object is served as when nobody said: neither the caller, for a
 * binary body, nor the provider.
 */
export const DEFAULT_CONTENT_TYPE = "application/octet-stream";

/**
 * The content type of `body`, for a caller that doesn't need `normalizeBody` to
 * read it: an explicit one wins, a string is UTF-8 text, a Blob or File keeps
 * its own, and everything else is opaque bytes.
 */
export const inferContentType = (body: Body, explicit?: string): string => {
  if (explicit) {
    return explicit;
  }

  if (isString(body)) {
    return "text/plain; charset=utf-8";
  }

  if (body instanceof Blob && body.type) {
    return body.type;
  }

  return DEFAULT_CONTENT_TYPE;
};

/**
 * Convert a {@link Body} into a uniform shape adapters can hand to their
 * underlying SDK.
 *
 * `contentTypeHint` always wins. Otherwise the type is inferred:
 * - strings → `"text/plain; charset=utf-8"`
 * - Blobs → `blob.type` if non-empty, else `"application/octet-stream"`
 * - everything else → `"application/octet-stream"`
 */
export const normalizeBody = async (
  body: Body,
  contentTypeHint?: string
): Promise<NormalizedBody> => {
  if (isString(body)) {
    const data = new TextEncoder().encode(body);

    return {
      contentLength: data.byteLength,
      contentType: contentTypeHint ?? "text/plain; charset=utf-8",
      data,
    };
  }

  if (body instanceof Uint8Array) {
    return {
      contentLength: body.byteLength,
      contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
      data: body,
    };
  }

  if (body instanceof ArrayBuffer) {
    const data = new Uint8Array(body);

    return {
      contentLength: data.byteLength,
      contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
      data,
    };
  }

  if (ArrayBuffer.isView(body)) {
    const data = new Uint8Array(body.buffer, body.byteOffset, body.byteLength);

    return {
      contentLength: data.byteLength,
      contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
      data,
    };
  }

  if (body instanceof Blob) {
    const buf = new Uint8Array(await body.arrayBuffer());

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? (body.type || DEFAULT_CONTENT_TYPE),
      data: buf,
    };
  }

  return {
    contentType: contentTypeHint ?? DEFAULT_CONTENT_TYPE,
    data: body,
  };
};

// =============================================================================
// Error mapping factory
// =============================================================================

export interface ErrorExtract {
  /**
   * Provider-specific error identifier (the string code from the response
   * body or SDK error class — e.g. `"NoSuchKey"`, `"BlobNotFound"`,
   * `"Duplicate"`). Matched against the sets in {@link ErrorMapperConfig.codes}.
   */
  code?: string;
  /**
   * HTTP status code. Matched against the standard buckets — 404 →
   * NotFound, 401/403 → Unauthorized, 409/412 → Conflict.
   */
  status?: number;
  message?: string;
}

export interface ErrorMapperConfig {
  /** Used as the fallback `Provider`-code message when the source error has none. */
  providerLabel: string;
  /**
   * Storage-error code strings that should map to each `FilesErrorCode`.
   * Pass empty `Set`s for providers that classify only by HTTP status.
   */
  codes: {
    notFound: ReadonlySet<string>;
    unauthorized: ReadonlySet<string>;
    conflict: ReadonlySet<string>;
  };
  /**
   * Pull a `{ code, status, message }` triple out of an unknown provider
   * error. Different SDKs put these on different fields (e.g. AWS uses
   * `$metadata.httpStatusCode`, Azure uses `details.errorCode`, Supabase
   * stringifies its code under `statusCode`) — encode that variance here.
   */
  extract: (cause: unknown) => ErrorExtract;
}

const classify = (
  config: ErrorMapperConfig,
  code: string | undefined,
  status: number | undefined
): ProviderFilesErrorCode => {
  const fromStatus = classifyHttpStatus(status);

  if ((code && config.codes.notFound.has(code)) || fromStatus === "NotFound") {
    return "NotFound";
  }

  if (
    (code && config.codes.unauthorized.has(code)) ||
    fromStatus === "Unauthorized"
  ) {
    return "Unauthorized";
  }

  if ((code && config.codes.conflict.has(code)) || fromStatus === "Conflict") {
    return "Conflict";
  }

  return "Provider";
};

/**
 * Build a `(cause) => FilesError` mapper from a per-provider config. The
 * returned function:
 * - returns `cause` unchanged if it's already a {@link FilesError} (so
 *   adapters can re-throw their own programmatic errors without
 *   re-wrapping)
 * - extracts code/status/message via `config.extract`
 * - classifies via the provider's code sets and the standard HTTP status
 *   buckets (a `416` is `Invalid`: see {@link unsatisfiableRange})
 * - preserves the original error as `cause`
 */
export const makeErrorMapper = (
  config: ErrorMapperConfig
): ((cause: unknown) => FilesError) => {
  const fallback: Record<ProviderFilesErrorCode, string> = {
    Conflict: "Conflict",
    NotFound: "Not found",
    Provider: config.providerLabel,
    Unauthorized: "Unauthorized",
  };

  return (cause) => {
    if (cause instanceof FilesError) {
      return cause;
    }

    const { code, status, message } = config.extract(cause);

    if (isUnsatisfiableRange(code, status)) {
      return unsatisfiableRange(cause, message);
    }

    const errorCode = classify(config, code, status);

    return new FilesError(errorCode, message ?? fallback[errorCode], cause);
  };
};

/**
 * Standard `exists()` scaffold for providers whose "does this object exist?"
 * probe is "attempt a metadata lookup and classify NotFound specially".
 *
 * The `probe` should be the cheapest provider call that can distinguish
 * present vs missing for the adapter. Successful probes return `true`;
 * mapped `NotFound` errors return `false`; every other failure is rethrown.
 */
export const existsByProbe = async <Probe>(
  probe: () => Promise<Probe>,
  mapError: (cause: unknown) => FilesError
): Promise<boolean> => {
  try {
    await probe();

    return true;
  } catch (error) {
    const mapped = mapError(error);

    if (mapped.code === "NotFound") {
      return false;
    }

    throw mapped;
  }
};

/**
 * Drain a `ReadableStream<Uint8Array>` into a single concatenated `Uint8Array`.
 * Used by adapters whose SDK lacks a streaming upload form and by
 * {@link createStoredFile} when a stream body is read into a buffering
 * accessor. Aborting `signal` cancels the stream and rejects with an
 * `aborted` {@link FilesError}.
 */
export const collectStream = async (
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  maxBytes?: number
): Promise<Uint8Array> => {
  const reader = stream.getReader();

  const onAbort = async () => {
    try {
      await reader.cancel(signal?.reason);
    } catch {
      // The abort, not a failure cancelling the source, is what the caller sees.
    }
  };

  signal?.addEventListener("abort", onAbort, { once: true });

  if (signal?.aborted) {
    onAbort();
  }

  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      // eslint-disable-next-line no-await-in-loop -- single stream reader; chunks arrive sequentially.
      const { done, value } = await reader.read();

      // Cancelling settles a pending read as `done`, so check the signal first
      // or a cut-off body would pass as the whole thing.
      if (signal?.aborted) {
        throw abortError(signal.reason);
      }

      if (done) {
        break;
      }

      if (value) {
        total += value.byteLength;

        if (maxBytes !== undefined && total > maxBytes) {
          // oxlint-disable-next-line no-await-in-loop -- cancel the stream before returning the limit error
          await Promise.allSettled([reader.cancel()]);
          throw new FilesError(
            "Invalid",
            `stream exceeds the ${maxBytes}-byte limit`
          );
        }

        chunks.push(value);
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
};

/**
 * Synchronously determine a body's byte length when it's cheap to know.
 * Returns `undefined` for a `ReadableStream`, whose length is unknown until
 * drained. Used to surface a `total` in upload-progress reports without
 * consuming the body.
 */
export const byteLengthOf = (body: Body): number | undefined => {
  if (isString(body)) {
    return new TextEncoder().encode(body).byteLength;
  }

  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }

  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }

  if (body instanceof Blob) {
    return body.size;
  }

  return undefined;
};

/**
 * Wrap a byte stream so it reports cumulative progress as it's consumed. The
 * returned stream yields the same chunks in the same order; `onChunk` is
 * called with the running byte total after each chunk is forwarded. Pulls
 * lazily, so the total tracks what the downstream reader (the adapter) has
 * actually drained — which approximates upload progress for streaming
 * adapters. Used to drive `onProgress` for `ReadableStream` bodies without
 * buffering them.
 */
export const countingStream = (
  stream: ReadableStream<Uint8Array>,
  onChunk: (loaded: number) => void
): ReadableStream<Uint8Array> => {
  // The source reader is acquired on first pull, not up front — and with a
  // zero high-water mark the first pull waits for the adapter's first read
  // rather than firing at construction. An upload that fails before the
  // adapter reads a byte therefore leaves the caller's stream unlocked (and
  // cancellable) rather than pinned by a wrapper nobody drains.
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let loaded = 0;

  return new ReadableStream<Uint8Array>(
    {
      async cancel(reason) {
        if (!reader) {
          await stream.cancel(reason);

          return;
        }

        await reader.cancel(reason);
        reader.releaseLock();
      },
      async pull(controller) {
        reader ??= stream.getReader();
        const { done, value } = await reader.read();

        if (done) {
          controller.close();

          return;
        }

        if (value) {
          loaded += value.byteLength;
          controller.enqueue(value);
          onChunk(loaded);
        }
      },
    },
    { highWaterMark: 0 }
  );
};

interface CountedBody<T> {
  body: T | ReadableStream<Uint8Array>;
  /** Bytes sent: all of them up front, or what has been read of a stream. */
  sent: () => number;
}

/**
 * A body to upload and how many of its bytes have been sent, which gives an
 * upload its size when the provider's response has none and a lookup may be
 * refused.
 */
export const countSent = <T extends Body>(body: T): CountedBody<T> => {
  if (!(body instanceof ReadableStream)) {
    const size = byteLengthOf(body) ?? 0;

    return { body, sent: () => size };
  }

  let sent = 0;

  return {
    body: countingStream(body, (loaded) => {
      sent = loaded;
    }),
    sent: () => sent,
  };
};

/**
 * Call `send` with `data`. While it runs, aborting `signal` cancels a stream
 * and fails what `send` is reading from it.
 *
 * A client that is told to abort stops sending, but one that is waiting for
 * the stream's next chunk goes on waiting: the source stays open, and any
 * cleanup the client does once its reads settle never starts. Node's `fetch`
 * never cancels the body of a request it drops, whatever the reason.
 *
 * The listener goes when `send` settles, so a long-lived signal doesn't keep
 * finished uploads reachable. The source's lock goes with it, signal or not, so
 * the caller can still cancel a stream whose upload failed part way.
 */
export const cancelOnAbort = async <Data, Result>(
  data: Data | ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined,
  send: (data: Data | ReadableStream<Uint8Array>) => Promise<Result>
): Promise<Result> => {
  if (!(data instanceof ReadableStream)) {
    return await send(data);
  }

  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  const source = new ReadableStream<Uint8Array>(
    {
      async cancel(reason) {
        await (reader ?? data).cancel(reason);
      },
      async pull(out) {
        reader ??= data.getReader();
        const { done, value } = await reader.read();

        // Cancelling settles a pending read as `done`. Closing here would pass
        // a cut-off body as the whole thing; `onAbort` has failed it already.
        if (signal?.aborted) {
          return;
        }

        if (done) {
          out.close();
        } else {
          out.enqueue(value);
        }
      },
      start(out) {
        controller = out;
      },
    },
    { highWaterMark: 0 }
  );

  const onAbort = async () => {
    controller?.error(abortError(signal?.reason));

    try {
      await (reader ?? data).cancel(signal?.reason);
    } catch {
      // The abort, not a failure cancelling the source, is what the caller sees.
    }
  };

  if (signal?.aborted) {
    // The event has been and gone.
    void onAbort();
  } else {
    signal?.addEventListener("abort", onAbort, { once: true });
  }

  try {
    return await send(source);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader?.releaseLock();
  }
};

/**
 * Whether an upload caller opted into multipart — a truthy boolean or a
 * {@link MultipartOptions} object. Shared by the adapters that branch on it.
 */
export const isMultipartRequested = (
  multipart: boolean | MultipartOptions | undefined
): boolean => multipart !== undefined && multipart !== false;

const GCS_RESUMABLE_CHUNK_MULTIPLE = 256 * 1024;

/**
 * Round a multipart `partSize` to a chunk size valid for `@google-cloud/storage`
 * resumable uploads — a multiple of 256 KiB, never below one unit. Shared by the
 * GCS and Firebase Storage adapters. Returns `undefined` when no `partSize` was
 * supplied (or `multipart` was a bare boolean) so the SDK default applies.
 */
export const resumableChunkSize = (
  multipart: boolean | MultipartOptions | undefined
): number | undefined => {
  const partSize = isObject(multipart) ? multipart.partSize : undefined;

  if (partSize === undefined) {
    return;
  }

  const rounded =
    Math.floor(partSize / GCS_RESUMABLE_CHUNK_MULTIPLE) *
    GCS_RESUMABLE_CHUNK_MULTIPLE;

  return Math.max(rounded, GCS_RESUMABLE_CHUNK_MULTIPLE);
};

/**
 * Worker-pool width for a bulk operation: the caller's `concurrency` when it
 * is a positive integer, else 8.
 */
const poolSize = (concurrency: number | undefined): number =>
  concurrency !== undefined && Number.isInteger(concurrency) && concurrency > 0
    ? concurrency
    : 8;

export const deleteManyWithFallback = async (
  keys: string[],
  remove: (key: string) => Promise<void>,
  opts?: DeleteManyOptions,
  mapError: (cause: unknown) => FilesError = FilesError.wrap
): Promise<DeleteManyResult> => {
  const deleted: string[] = [];
  const errors: BulkError[] = [];

  if (keys.length === 0) {
    return { results: deleted };
  }

  if (opts?.stopOnError) {
    for (const key of keys) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- stopOnError runs sequentially and returns on first failure
        await remove(key);
        deleted.push(key);
      } catch (error) {
        errors.push({ error: mapError(error), key });

        return { errors, results: deleted };
      }
    }

    return { results: deleted };
  }

  const concurrency = poolSize(opts?.concurrency);
  const success = Array.from<boolean>({ length: keys.length }).fill(false);

  const failed = Array.from<BulkError | undefined>({
    length: keys.length,
  });

  let index = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, keys.length) }, async () => {
      while (index < keys.length) {
        const current = index;
        index += 1;
        const key = keys[current];

        if (key === undefined) {
          // A sparse/`undefined` slot (only reachable past the type system)
          // skips just that slot — `return` would kill this worker and, at
          // low concurrency, silently strand every key after it.
          continue;
        }

        try {
          // eslint-disable-next-line no-await-in-loop -- worker drains the shared index serially; concurrency is the worker pool.
          await remove(key);
          success[current] = true;
        } catch (error) {
          failed[current] = { error: mapError(error), key };
        }
      }
    })
  );

  for (const [current, key] of keys.entries()) {
    if (success[current]) {
      deleted.push(key);
      continue;
    }

    if (failed[current]) {
      errors.push(failed[current]);
    }
  }

  if (errors.length === 0) {
    return { results: deleted };
  }

  return { errors, results: deleted };
};

/**
 * Run an operation over many items with bounded concurrency, collecting typed
 * successes and per-key failures in input order — the generic engine behind
 * the array form of `upload` / `download` / `head` / `exists`. No provider
 * exposes a native batch primitive for those, so every adapter fans out here.
 *
 * Mirrors {@link deleteManyWithFallback}: `stopOnError` runs sequentially and
 * returns at the first failure; otherwise a worker pool of `concurrency`
 * (default 8) drains the list, recording each outcome at its input index so
 * the returned `results` and `errors` stay in the order the caller supplied.
 * A separate `success` flag guards against an `Out` value that is itself
 * falsy.
 */
export const mapMany = async <Item, Out>(
  items: Item[],
  keyOf: (item: Item) => string,
  run: (item: Item) => Promise<Out>,
  opts?: BulkOptions,
  mapError: (cause: unknown) => FilesError = FilesError.wrap
): Promise<{ results: Out[]; errors: BulkError[] }> => {
  const results: Out[] = [];
  const errors: BulkError[] = [];

  if (items.length === 0) {
    return { errors, results };
  }

  if (opts?.stopOnError) {
    for (const item of items) {
      try {
        // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- stopOnError runs sequentially and returns on first failure
        results.push(await run(item));
      } catch (error) {
        errors.push({ error: mapError(error), key: keyOf(item) });

        return { errors, results };
      }
    }

    return { errors, results };
  }

  const concurrency = poolSize(opts?.concurrency);
  const success = Array.from<boolean>({ length: items.length }).fill(false);
  const succeeded = Array.from<Out | undefined>({ length: items.length });
  const failed = Array.from<BulkError | undefined>({ length: items.length });
  let index = 0;

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, async () => {
      while (index < items.length) {
        const current = index;
        index += 1;
        const item = items[current];

        if (item === undefined) {
          // A sparse/`undefined` slot (only reachable past the type system)
          // skips just that slot — `return` would kill this worker and, at
          // low concurrency, silently strand every item after it.
          continue;
        }

        try {
          // eslint-disable-next-line no-await-in-loop -- worker drains the shared index serially; concurrency is the worker pool.
          succeeded[current] = await run(item);
          success[current] = true;
        } catch (error) {
          failed[current] = { error: mapError(error), key: keyOf(item) };
        }
      }
    })
  );

  for (const [current] of items.entries()) {
    if (success[current]) {
      // SAFETY: `success[current]` is set only in the branch that assigned
      // `succeeded[current]` from `run`, so the slot holds an `Out` (which
      // may itself be a falsy value — hence the separate flag).
      results.push(succeeded[current] as Out);
      continue;
    }

    const failure = failed[current];

    if (failure) {
      errors.push(failure);
    }
  }

  return { errors, results };
};

/** An ETag without the quotes HTTP puts around it. */
export const stripEtag = (etag: string | undefined): string | undefined => {
  if (!etag) {
    return;
  }

  return etag.replaceAll(/^"+|"+$/gu, "");
};

/** The last segment of a key. */
export const basename = (key: string): string =>
  key.slice(key.lastIndexOf("/") + 1);

/** `signal`, also aborted after `timeoutMs`; 0 or less sets no timeout. */
export const withTimeoutSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal | undefined => {
  if (timeoutMs <= 0) {
    return signal;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
};
