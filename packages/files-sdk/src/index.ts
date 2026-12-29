import { copiesToMove } from "./internal/copying-move.js";
import {
  byteLengthOf,
  countingStream,
  deleteManyWithFallback,
  hasDotSegment,
  isMultipartRequested,
  mapMany,
} from "./internal/core.js";
import { emitHook } from "./internal/emit-hook.js";
import { FilesError, contentTypeUnsupported } from "./internal/errors.js";
import type { EventCapability, FileEvent } from "./internal/events.js";
import { FOLD_PROVIDER_EVENT } from "./internal/events.js";
import { globPrefix } from "./internal/glob.js";
import { isFunction, isNumber, isObject, isString } from "./internal/is.js";
import { isSingleMediaType } from "./internal/media-type.js";
import { forInstance } from "./internal/per-instance.js";
import {
  buildReceipt,
  bufferedBodyBytes,
  receiptOpFor,
  resolveReceiptsConfig,
  sha256Hex,
} from "./internal/receipts.js";
import type {
  ConditionalActionType,
  Receipt,
  ReceiptsConfig,
} from "./internal/receipts.js";
import { runResumableUpload } from "./internal/resumable.js";
import type {
  ResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  UploadControl,
} from "./internal/resumable.js";
import {
  abortError,
  canRetry,
  maxRetries,
  mergeSignals,
  retryBackoff,
  runWithSignal,
  sleep,
  throwIfAborted,
  timeoutMs,
} from "./internal/retry.js";
import { buildSearchMatcher } from "./internal/search-matcher.js";
import { requireRangedBytes } from "./internal/stored-file.js";

export { rejectConditional } from "./internal/conditional.js";

export { FilesError, type FilesErrorCode } from "./internal/errors.js";

export type {
  EventCapability,
  EventFormat,
  FileEvent,
  FileEventSource,
  FileEventType,
} from "./internal/events.js";

export { UploadControl } from "./internal/resumable.js";

export type {
  OffsetResumableDriver,
  PartMeta,
  PartsResumableDriver,
  ResumableCallOptions,
  ResumableCompleteOptions,
  ResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  UploadControlStatus,
} from "./internal/resumable.js";

export type {
  ConditionalActionType,
  Receipt,
  ReceiptOp,
} from "./internal/receipts.js";

export type { BodySource } from "./internal/stored-file.js";

export { createStoredFile } from "./internal/stored-file.js";

export {
  sync,
  type SyncCompare,
  type SyncOptions,
  type SyncProgress,
  type SyncResult,
} from "./internal/sync.js";

export {
  transfer,
  type TransferOptions,
  type TransferProgress,
  type TransferResult,
} from "./internal/transfer.js";

// Provider catalog. The full data, per-provider env specs, and helpers live in
// the zero-dependency `files-sdk/providers` subpath; the name list and core
// types are surfaced here too so callers can discover providers without a
// second import.
export {
  type Provider,
  PROVIDER_NAMES,
  type ProviderSlug,
} from "./providers/index.js";

export type Body =
  | Blob
  | File
  | ReadableStream<Uint8Array>
  | ArrayBuffer
  | ArrayBufferView
  | Uint8Array
  | string;

export interface RetryBackoffContext {
  /**
   * Retry attempt number, starting at 1 for the first retry after the
   * initial failed call.
   */
  attempt: number;
  error: FilesError;
}

export type RetryOptions =
  | number
  | {
      max: number;
      backoff?: (ctx: RetryBackoffContext) => number;
    };

export interface OperationOptions {
  /**
   * Abort the operation when this signal is aborted. When both constructor
   * and per-call signals are provided, either one can abort the call.
   */
  signal?: AbortSignal;
  /**
   * Timeout in milliseconds, applied to each attempt (not the call as a
   * whole). A timeout aborts the operation and is not retried. `0` or a
   * negative value disables timeout handling.
   */
  timeout?: number;
  /**
   * Retry provider failures. A number is treated as `{ max: number }`.
   */
  retries?: RetryOptions;
}

/** A native compare-and-set predicate for a single upload. */
export type UploadCondition =
  | { type: "create" }
  | { type: "replace"; etag: string };

/**
 * A single upload-progress report. Passed to {@link UploadOptions.onProgress}
 * (and {@link UploadManyOptions.onProgress}, which also carries the item `key`).
 */
export interface UploadProgress {
  /** Cumulative bytes sent so far. */
  loaded: number;
  /**
   * Total bytes to send, when known. Present for buffered bodies (`File`,
   * `Blob`, `ArrayBuffer`, `Uint8Array`, `string`); omitted for
   * `ReadableStream` bodies of unknown length, where only `loaded` can be
   * reported.
   */
  total?: number;
}

/**
 * Tuning for multipart uploads. Pass `multipart: true` for sensible defaults,
 * or an object to override them. See {@link UploadOptions.multipart}.
 */
export interface MultipartOptions {
  /**
   * Size of each uploaded part, in bytes. Defaults to 5 MiB
   * (`5 * 1024 * 1024`) — also the S3-enforced minimum for every part except
   * the last. Adapters that chunk natively round this to their own valid
   * granularity (OneDrive to a 320-KiB multiple, GCS/Firebase to 256 KiB).
   */
  partSize?: number;
  /**
   * How many parts upload in parallel. Defaults to `4`. Higher values trade
   * memory (up to `partSize * concurrency` buffered at once) for throughput.
   */
  concurrency?: number;
}

export interface UploadOptions extends OperationOptions {
  /**
   * Apply the upload atomically only when the destination is absent
   * (`create`) or still has the supplied strong ETag (`replace`). Conditional
   * uploads require a native adapter primitive and are unavailable for bulk,
   * multipart, and resumable uploads.
   */
  condition?: UploadCondition;
  /**
   * MIME type stored alongside the object and returned to readers in the
   * `Content-Type` response header. Inferred from `File` / `Blob` `type`
   * when not set; falls back to `application/octet-stream`.
   */
  contentType?: string;
  /**
   * `Cache-Control` header stored on the object. Sent verbatim to the
   * provider; controls how downstream caches and browsers cache reads of
   * this key.
   *
   * **Throws** a {@link FilesError} on adapters with no cache-control field
   * (FTP, SFTP, WebDAV, Dropbox, Box, Google Drive, OneDrive, SharePoint,
   * Cloudinary, Appwrite, PocketBase, Bunny Storage, Convex, UploadThing, Bun's
   * S3) rather than silently dropping it — check
   * {@link AdapterCapabilities.cacheControl} to branch at runtime.
   */
  cacheControl?: string;
  /**
   * Arbitrary user metadata stored alongside the object. Returned by
   * `head()` and `list()` where the provider supports it.
   *
   * **Throws** a {@link FilesError} on adapters with no user-metadata primitive
   * (Vercel Blob, UploadThing, FTP, SFTP, WebDAV, Dropbox, Box, OneDrive,
   * SharePoint, Cloudinary, Appwrite, PocketBase, Bunny Storage, Convex, Bun's
   * S3) rather than silently dropping it, mirroring the
   * {@link DownloadOptions.range} gate.
   * An empty object is treated as "no metadata" and never throws. Check
   * {@link AdapterCapabilities.metadata} to branch at runtime.
   */
  metadata?: Record<string, string>;
  /**
   * Called as the upload makes progress, for driving a progress bar.
   * Fire-and-forget: a throw from it is swallowed and never fails (or
   * retries) the upload.
   *
   * Granularity depends on the body and the adapter:
   * - A `ReadableStream` body is reported byte-by-byte as the adapter
   *   consumes it (`total` is omitted unless the length is known).
   * - A buffered body (`File`, `Blob`, `ArrayBuffer`, `Uint8Array`, `string`)
   *   is handed to the provider whole, so it reports `{ loaded: 0, total }`
   *   then `{ loaded: total, total }` — unless the adapter reports true
   *   progress itself (see below).
   * - **S3 and the S3-compatible adapters** report true byte-level progress
   *   for every body type (including multipart for large files). This path
   *   uses `@aws-sdk/lib-storage`, an optional peer dependency that must be
   *   installed when `onProgress` is used with those adapters.
   *
   * Only fires while the upload is in flight and on success; a failed upload
   * does not emit a final event. On retry, progress restarts.
   */
  onProgress?: (progress: UploadProgress) => void;
  /**
   * Upload the body in parallel parts instead of a single request. Pass `true`
   * for sensible defaults (5 MiB parts, 4 in flight), or an object to tune
   * `partSize` / `concurrency`. Multipart is the robust path for large objects
   * and for `ReadableStream` bodies of unknown length: a single PUT must buffer
   * or know the length up front, while multipart streams part-by-part.
   *
   * On S3-family adapters (on the `aws-sdk` client) this routes through
   * `@aws-sdk/lib-storage` (an optional peer dependency) and is
   * **auto-engaged for unknown-length streams** even when this flag is unset.
   * OneDrive, GCS, Firebase, and Azure map it to their native chunking; other
   * adapters already stream or chunk transparently and ignore it. The one
   * exception is the S3 `fetch` client (`s3Fetch()`, and R2 / MinIO / RustFS /
   * Garage / SeaweedFS with `client: "fetch"`), which **throws** unless a
   * {@link control} is passed too, rather than silently buffering the body into
   * a single PUT.
   */
  multipart?: boolean | MultipartOptions;
  /**
   * Drive the upload through a pause-able, resumable session. Construct an
   * {@link UploadControl}, pass it here, and call `pause()` / `resume()` /
   * `abort()` on it; persist `control.toJSON()` and rehydrate with
   * `UploadControl.from(token)` to resume in a later process.
   *
   * Requires a body with a known length (`File`, `Blob`, `ArrayBuffer`, a typed
   * array, or `string`) — a `ReadableStream` can't be re-read to resume.
   * Supported on S3 and the S3-compatible adapters (on either client
   * engine), Bun's S3, GCS, Firebase Storage, Azure Blob, Google
   * Drive, OneDrive, SharePoint, Dropbox, Box, Vercel Blob, Supabase,
   * Appwrite, Cloudinary, FTP, SFTP, `fs`, and the in-memory adapter; others
   * (including the R2 Workers binding) throw. Check
   * {@link AdapterCapabilities.resumable} to branch at runtime. Not available
   * in the array (bulk) form of `upload`.
   */
  control?: UploadControl;
}

/**
 * An object's metadata, without its body — what `head()`, `list()`,
 * `listAll()`, and `search()` return, and what `upload()` resolves to. Reading
 * the bytes is always an explicit `download()`.
 */
export interface FileInfo {
  key: string;
  /** Size in bytes. */
  size: number;
  /** The stored `Content-Type` (`application/octet-stream` when unknown). */
  contentType: string;
  etag?: string;
  /** Last-modified time, in milliseconds since the epoch. */
  lastModified?: number;
  /**
   * User metadata, where the adapter stores it and the call returns it
   * (`head()` always does; `list()` only on adapters whose listing carries it).
   */
  metadata?: Record<string, string>;
}

/** What `upload()` resolves to: the stored object's {@link FileInfo}. */
export type UploadResult = FileInfo;

/** A conditional upload always returns the new strong ETag. */
export type ConditionalUploadResult = UploadResult & { etag: string };

/**
 * A downloaded object: its {@link FileInfo} plus the body, behind `File`-like
 * accessors. `name` and `type` mirror `key` and `contentType`, so it can stand
 * in where a `File` is expected.
 */
export interface StoredFile extends FileInfo {
  /** Same as `key` (the `File`-like name). */
  name: string;
  /** Same as `contentType` (the `File`-like MIME type). */
  type: string;
  arrayBuffer: () => Promise<ArrayBuffer>;
  text: () => Promise<string>;
  stream: () => ReadableStream<Uint8Array>;
  blob: () => Promise<Blob>;
}

/**
 * A contiguous byte range to download, mirroring the HTTP `Range` header
 * (`bytes=start-end`) the supporting adapters issue under the hood.
 *
 * Both bounds are **0-based**, and `end` is **inclusive** — `{ start: 0, end:
 * 99 }` is the first 100 bytes, matching the wire semantics of S3, GCS, Azure,
 * and `fetch`. This is deliberately *not* `slice()` semantics (where `end`
 * would be exclusive); the bytes returned line up with what a `Range` request
 * would yield.
 */
export interface ByteRange {
  /** First byte to return, 0-based and inclusive. Must be a non-negative integer. */
  start: number;
  /**
   * Last byte to return, 0-based and **inclusive**. Omit to read from `start`
   * to the end of the object (`bytes=start-`). When set, must be an integer
   * `>= start`.
   */
  end?: number;
}

export interface DownloadOptions extends OperationOptions {
  /** Read only the exact object identified by this strong ETag. */
  condition?: { etag: string };
  as?: "blob" | "stream";
  /**
   * Download only a contiguous slice of the object instead of the whole thing
   * — the building block for video seeking and resumable downloads. The
   * returned {@link StoredFile} carries just the requested bytes, and its
   * `size` reflects the range length (not the full object).
   *
   * A range that starts at or past the end of the object throws `Invalid`, as
   * does any range of an empty one. An `end` past the last byte is fine: the
   * result stops where the object does.
   *
   * **Supported** by most adapters: S3 and the S3-compatible adapters (R2,
   * MinIO, DigitalOcean Spaces, Wasabi, Tigris, Backblaze B2, Storj, Hetzner,
   * Akamai, and the rest of the `s3()` family), Bun's S3, Google Cloud
   * Storage, Firebase Storage, Azure Blob, Google Drive, Dropbox, Box,
   * OneDrive, SharePoint, Cloudinary, WebDAV, UploadThing, PocketBase, Vercel
   * Blob (public mode), the local `fs` adapter, the in-memory adapter, and
   * SFTP / FTP. SFTP uses native read-stream offsets; FTP begins the transfer
   * at the REST start offset and trims a bounded `end` client-side (an
   * open-ended range transfers only what's needed).
   *
   * **Throws** a {@link FilesError} on adapters with no range primitive
   * (Appwrite, Bunny Storage, Convex, Netlify Blobs, Supabase, Vercel Blob in
   * private mode) rather than silently downloading the whole object and
   * slicing it — so the bandwidth saving is never quietly lost. Check
   * {@link AdapterCapabilities.rangeRead} to branch at runtime.
   */
  range?: ByteRange;
}

/** Options passed to an adapter's native conditional upload primitive. */
export type AdapterUploadOptions = Omit<
  UploadOptions,
  "condition" | "control" | "multipart"
>;

/** Options passed to an adapter's native exact-read primitive. */
export type AdapterDownloadOptions = Omit<DownloadOptions, "condition">;

/** Options for a single delete, including an optional native ETag predicate. */
export interface DeleteOptions extends OperationOptions {
  condition?: { etag: string };
}

/** The source and destination predicates for a native conditional copy. */
export interface CopyCondition {
  source: { etag: string };
  destination: UploadCondition;
}

/** Options for a copy, including optional atomic source/destination checks. */
export interface CopyOptions extends OperationOptions {
  condition?: CopyCondition;
}

/** The public conditional-upload overload, which excludes unsupported modes. */
export type ConditionalUploadOptions = AdapterUploadOptions & {
  condition: UploadCondition;
};

export interface ListOptions extends OperationOptions {
  /**
   * Filter results to keys that start with this string. Omit to list
   * everything in the bucket.
   */
  prefix?: string;
  /**
   * Continuation token from a prior result. Pass the `cursor` field of the
   * previous page back in to fetch the next page; omit on the first call.
   *
   * A cursor is only valid for the exact `prefix` **and** `delimiter` it was
   * produced with — hold both constant across a paginated sequence.
   */
  cursor?: string;
  /**
   * Maximum number of items to return per page. Capped per-provider (most
   * providers max around 1000). Defaults to 1000.
   */
  limit?: number;
  /**
   * Collapse keys at this boundary into "folders" (S3-style common prefixes),
   * the building block for a file-browser UI. With `delimiter: "/"` and
   * `prefix: "photos/"`, the page's `items` are only the direct files
   * (`photos/cover.jpg`) and {@link ListResult.prefixes} holds the subfolders
   * (`photos/2023/`, `photos/2024/`) — the keys nested deeper are folded into
   * those prefixes rather than listed.
   *
   * **Supported** by the object-store adapters with native common-prefix
   * listing (S3 and the whole `s3()` family, R2, Bun's S3, Google Cloud
   * Storage, Firebase Storage, Azure Blob), the local `fs`, in-memory, FTP,
   * SFTP, WebDAV, Google Drive, and Cloudinary adapters (any delimiter
   * string), plus the folder-based providers (Vercel Blob, Netlify Blobs,
   * Supabase, Dropbox, Box, OneDrive, SharePoint) which only accept `"/"`.
   *
   * **Throws** a {@link FilesError} on adapters with no folder concept
   * (UploadThing, Appwrite, PocketBase, Convex, Bunny Storage) rather than
   * silently returning a flat list. Check
   * {@link AdapterCapabilities.delimiter} to branch at runtime. Must be a
   * non-empty string.
   */
  delimiter?: string;
}

export interface ListResult {
  items: FileInfo[];
  /**
   * Common prefixes ("folders") when {@link ListOptions.delimiter} is set —
   * full keys including the trailing delimiter, e.g. `["photos/2023/",
   * "photos/2024/"]`. Omitted when no delimiter is set or none are found. When
   * the {@link Files} instance has a client `prefix`, these are scoped/stripped
   * identically to item keys.
   */
  prefixes?: string[];
  cursor?: string;
}

/**
 * How a string {@link SearchOptions.match | pattern} is interpreted by
 * {@link Files.search}. A `RegExp` pattern ignores this and always matches by
 * regex.
 *
 * - `"glob"` (default) — standard glob (via picomatch): `*` matches a run of
 *   characters within a path segment, `**` spans segments, `?` is a single
 *   non-`/` character, plus `[a-z]` classes, `{a,b}` braces, and a leading `!`
 *   to negate. Dotfiles are matched (keys are opaque, not hidden files). A glob
 *   with no wildcards (e.g. `"report.pdf"`) is an **exact** key match, not a
 *   substring match.
 * - `"regex"` — the string is compiled to a `RegExp` (with the `u` flag) and
 *   tested against the key.
 * - `"substring"` — matches keys that contain the pattern anywhere.
 * - `"exact"` — matches keys equal to the pattern.
 */
export type SearchMatch = "glob" | "regex" | "substring" | "exact";

export interface SearchOptions extends OperationOptions {
  /**
   * Restrict the underlying walk to keys starting with this prefix. For a glob
   * pattern a literal prefix is inferred automatically (`uploads/2024/*.pdf`
   * walks only the `uploads/2024` prefix); set this explicitly to bound a
   * `regex`, `substring`, or `caseInsensitive` search — which have no inferable
   * prefix — to part of a large bucket. Composes with the {@link Files}
   * instance `prefix` exactly like {@link ListOptions.prefix}.
   */
  prefix?: string;
  /**
   * Page size for each underlying `list()` call — the walk's batch size, not a
   * cap on results. See {@link ListOptions.limit}.
   */
  limit?: number;
  /**
   * Stop after yielding this many matches. Omit to yield every match (the walk
   * still pages lazily, so memory stays bounded).
   */
  maxResults?: number;
  /**
   * How to interpret a string `pattern`. Defaults to `"glob"`. Ignored when
   * `pattern` is a `RegExp`.
   */
  match?: SearchMatch;
  /**
   * Match case-insensitively. Adds the `i` flag for `glob` and `regex` and
   * lowercases both sides for `substring` and `exact`. A `RegExp` that already
   * sets its own `i` flag is honored regardless. When set, the automatic glob
   * prefix push-down is disabled (a provider prefix filter is case-sensitive),
   * so pass an explicit `prefix` to bound a case-insensitive search. Defaults
   * to `false`.
   */
  caseInsensitive?: boolean;
}

/**
 * Shared controls for the array form of the bulk methods (`upload`,
 * `download`, `head`, `exists`, `delete`).
 */
export interface BulkOptions {
  /**
   * How many per-key operations run in parallel. Defaults to `8`. Ignored
   * when `stopOnError` is set — that path runs sequentially.
   *
   * A bulk `delete` on an adapter with a native batch primitive ignores it
   * too: S3 and the S3-compatible adapters (on the `aws-sdk` client), Azure,
   * Supabase, UploadThing, and the R2 Workers binding batch the keys into as
   * few requests as the provider allows, and FTP / SFTP delete sequentially
   * over one connection.
   * With a wrapping plugin installed, or without a native batch, the SDK fans
   * out to per-key `delete()` calls under this concurrency.
   */
  concurrency?: number;
  /**
   * When `true`, stop at the first failure and return immediately with the
   * results gathered so far plus that error. When `false` (default), process
   * every item and collect per-key failures in `errors`.
   *
   * It always runs the per-key calls one at a time, in input order — a bulk
   * `delete` included, which skips the adapter's native batch (a batch request
   * can't stop partway) — so it behaves the same with or without plugins.
   */
  stopOnError?: boolean;
}

/** The options for a bulk `delete` — the shared {@link BulkOptions}. */
export type DeleteManyOptions = BulkOptions;

/**
 * Options passed to an adapter's native bulk delete: the caller's
 * {@link DeleteManyOptions}, plus the `signal` of the slice it runs under.
 */
export interface AdapterDeleteManyOptions extends DeleteManyOptions {
  /**
   * Set while the constructor `signal` or `timeout` bounds the delete. Once
   * it aborts, the SDK has already reported the call's keys with the abort
   * error, so stop sending deletes, and cancel a request in flight where the
   * provider's client can: whatever the adapter returns or throws afterwards
   * is discarded. A `signal` in the caller's bulk options never reaches it.
   */
  signal?: AbortSignal;
}

/** A single per-key failure from the array form of a bulk method. */
export interface BulkError {
  key: string;
  error: FilesError;
}

/**
 * What the array form of every bulk method except `exists` resolves to. It
 * never throws on a partial failure: successes and per-key failures are
 * collected side by side, both in the order the items were supplied.
 */
export interface BulkResult<T> {
  /** Successes, in the order their items were supplied. */
  results: T[];
  /** Per-key failures. Omitted entirely when every item succeeded. */
  errors?: BulkError[];
}

/** A bulk `delete`: the keys that were deleted. */
export type DeleteManyResult = BulkResult<string>;

/** One item in the array form of {@link Files.upload}. */
export interface UploadManyItem {
  key: string;
  body: Body;
  /** Per-item MIME type. See {@link UploadOptions.contentType}. */
  contentType?: string;
  /** Per-item `Cache-Control`. See {@link UploadOptions.cacheControl}. */
  cacheControl?: string;
  /** Per-item user metadata. See {@link UploadOptions.metadata}. */
  metadata?: Record<string, string>;
  /** Per-item multipart toggle/tuning. See {@link UploadOptions.multipart}. */
  multipart?: boolean | MultipartOptions;
}

/** A bulk `upload`: each stored object's {@link FileInfo}. */
export type UploadManyResult = BulkResult<UploadResult>;

export interface UploadManyOptions extends BulkOptions {
  /**
   * Called as each item makes progress. Same semantics as
   * {@link UploadOptions.onProgress}, with the item's `key` added so callers
   * can attribute the report to a file when several upload concurrently.
   */
  onProgress?: (progress: UploadProgress & { key: string }) => void;
}

export interface DownloadManyOptions extends BulkOptions {
  /** Applied to every download. See {@link DownloadOptions.as}. */
  as?: "blob" | "stream";
}

/** A bulk `download`: each downloaded {@link StoredFile}. */
export type DownloadManyResult = BulkResult<StoredFile>;

/** A bulk `head`: each object's {@link FileInfo}. */
export type HeadManyResult = BulkResult<FileInfo>;

export interface ExistsManyResult {
  /** Keys that exist, in input order. */
  existing: string[];
  /** Keys the provider reports as missing, in input order. */
  missing: string[];
  /**
   * Keys whose existence couldn't be determined — a hard error (auth,
   * transport) rather than a clean present/absent answer. Omitted when none.
   */
  errors?: BulkError[];
}

export interface UrlOptions extends OperationOptions {
  /**
   * Ask for a URL that expires after this many seconds.
   *
   * Passing it always gets you an expiring URL or an error — never a
   * permanent link that ignores it:
   *
   * - On an instance that can sign ({@link SignedUrlCapability.supported}),
   *   the URL is signed, **even when a `publicBaseUrl` is configured** (a plain
   *   `url(key)` there still returns the permanent CDN link). With
   *   `signedUrl.expiry: "exact"` it expires after exactly `expiresIn`; with
   *   `"provider"` (Box, PocketBase, Dropbox temporary links) the provider sets
   *   the lifetime and `expiresIn` is advisory.
   * - On an instance that can't sign (Vercel Blob public, UploadThing
   *   public-read, Convex, Appwrite, the filesystem, …), it throws an
   *   `Unsupported` {@link FilesError} before the adapter is called.
   *
   * Omit it for the adapter's default: a signed URL with its default expiry,
   * or the permanent link when {@link AdapterCapabilities.publicUrl} is set.
   */
  expiresIn?: number;
  /**
   * Override the `Content-Disposition` header on the response.
   *
   * **Strongly recommended** for buckets that contain user-uploaded
   * content. Without this override, the browser uses the stored
   * Content-Type to decide whether to render or download, which means a
   * user-uploaded `.html` (or SVG with embedded scripts) will execute
   * inline at your bucket's origin — stored XSS in the trust context of
   * your domain. Pass `"attachment"` (or `'attachment; filename="..."'`)
   * to force a download.
   *
   * **Forces the signing path.** On signing adapters (S3, R2 HTTP, MinIO,
   * DigitalOcean Spaces, Storj, Hetzner, Akamai, Backblaze B2, Wasabi,
   * Tigris, R2 hybrid), passing this option always returns a
   * presigned URL —
   * even when `publicBaseUrl` is configured, because a permanent CDN URL
   * has no signature in which to bind the override. If `publicBaseUrl`
   * was the deliberate choice and you also need the security override,
   * the override wins (it's the safe default).
   *
   * **Throws** on Vercel Blob (no Content-Disposition primitive) and on
   * the R2 binding without HTTP credentials (can't sign). These cases
   * fail loudly rather than silently dropping the security ask.
   */
  responseContentDisposition?: string;
  /**
   * Override the `Content-Type` header on the response — for example to
   * preview a PDF that was stored as `application/octet-stream`, which a
   * browser would otherwise download even with an `inline` disposition.
   * Must be exactly one media type, in ASCII (`"application/pdf"`,
   * `"text/plain; charset=utf-8"`); anything else throws `Invalid`.
   *
   * The type is bound into the signature (S3's `response-content-type`, an
   * Azure SAS `rsct`, GCS's `responseType`), so it **forces the signing
   * path** like `responseContentDisposition`: a permanent `publicBaseUrl` /
   * CDN URL has no signature in which to bind it.
   *
   * Only honored where {@link SignedUrlCapability.contentType} is `true`
   * (the S3 family on either engine, Bun's S3, Google Cloud Storage,
   * Firebase Storage, and Azure with a signer). Everywhere else the
   * {@link Files} wrapper throws `Unsupported` before any provider I/O
   * rather than return a URL that serves the stored type.
   *
   * **Never pass an untrusted value.** A caller-chosen `text/html` or
   * `image/svg+xml` turns any stored bytes into a page that runs script at
   * your bucket's origin. Pair an override with `responseContentDisposition:
   * "attachment"` unless the type is one you deliberately render inline.
   */
  responseContentType?: string;
}

export interface SignUploadOptions extends OperationOptions {
  /**
   * How long the signed URL stays valid, in seconds. After it elapses, the
   * URL stops working and the client must request a new one.
   */
  expiresIn: number;
  /**
   * MIME type bound into the signature when the provider supports doing so.
   * Adapters that cannot enforce it at the signed URL layer throw rather
   * than returning an advisory header.
   */
  contentType?: string;
  /**
   * Maximum upload size in bytes, enforced server-side.
   *
   * **Strongly recommended when supported.** When omitted, the adapter falls
   * back to a presigned PUT URL with no server-side size limit — anyone with
   * the URL can upload an arbitrarily large file until `expiresIn` elapses.
   * When set, supporting adapters use a presigned POST form (S3 and the
   * S3-compatible adapters on the `aws-sdk` client) that enforces the size via
   * a `content-length-range` policy. Adapters whose direct-upload primitive
   * cannot enforce this (R2, the `fetch` S3 client, …) fail closed.
   */
  maxSize?: number;
  /**
   * Minimum upload size in bytes for the presigned POST policy. Defaults to
   * `1` — empty uploads are usually a sign of a broken client, and the most
   * common application assumption ("file present means real content") fails
   * silently when 0-byte objects can land. Pass `0` if you genuinely want to
   * allow empty uploads. Only used by adapters that can enforce `maxSize`;
   * adapters whose direct-upload primitive cannot enforce this fail closed.
   */
  minSize?: number;
}

export type SignedUpload =
  | {
      method: "PUT";
      url: string;
      headers?: Record<string, string>;
    }
  | {
      method: "POST";
      url: string;
      fields: Record<string, string>;
    };

/** How an adapter's {@link Adapter.url} produces a download URL. */
export interface SignedUrlCapability {
  /**
   * `true` when `url()` mints a signed or tokenized download URL that grants
   * access without the caller's own credentials and is more than a permanent
   * public link (an S3 SigV4 URL, an Azure SAS, a GCS signed URL, a Box or
   * PocketBase access-token URL, …). Whether such a URL honors
   * {@link UrlOptions.expiresIn} exactly is a separate, per-provider detail —
   * some providers pin the lifetime server-side and treat it as advisory; see
   * {@link SignedUrlCapability.expiry}. `false` when the adapter has no
   * signing primitive: a plain `url(key)` returns only a permanent URL (Vercel
   * Blob in public mode, Appwrite, Convex, the filesystem's `file://` /
   * `urlBaseUrl` URL) or throws because it cannot mint a URL at all (FTP/SFTP
   * without a `publicBaseUrl`, OneDrive / Google Drive outside their
   * public-link mode), and `url(key, { expiresIn })` is refused with an
   * `Unsupported` {@link FilesError} before the adapter runs — never answered
   * with a permanent link. When `false`, prefer `download()`.
   */
  supported: boolean;
  /**
   * What {@link UrlOptions.expiresIn} does on this instance:
   *
   * - `"exact"` — the URL expires after exactly `expiresIn` seconds (SigV4,
   *   SAS, GCS V4, Vercel Signed URLs).
   * - `"provider"` — the URL is tokenized and does expire, but the provider
   *   sets the lifetime; `expiresIn` is advisory (Box, PocketBase, Dropbox's
   *   4-hour temporary links).
   * - `"none"` — `url()` returns a permanent link (or throws), so an
   *   `expiresIn` is refused with `Unsupported` before the adapter runs.
   */
  expiry: SignedUrlExpiry;
  /**
   * `true` when a {@link UrlOptions.responseContentDisposition} is bound into
   * the signed URL (S3's `response-content-disposition`, an Azure SAS `rscd`,
   * GCS's `responseDisposition`). When `false`, passing one throws — so the
   * `files-sdk/api` gateway, which forces `attachment` by default, proxies the
   * download instead of redirecting.
   */
  disposition: boolean;
  /**
   * `true` when a {@link UrlOptions.responseContentType} is bound into the
   * signed URL (S3's `response-content-type`, an Azure SAS `rsct`, GCS's
   * `responseType`). When `false`, passing one throws `Unsupported` before
   * the adapter runs — so the `files-sdk/api` gateway proxies a download
   * whose `authorize` overrides the content type instead of redirecting.
   *
   * Always reported by the adapter's own snapshot, but optional so a
   * plugin's {@link FilesPlugin.capabilities} hook that builds its own
   * `signedUrl` object needn't name it. A missing value reads as `false`.
   */
  contentType?: boolean;
  /**
   * Hard upper bound on `expiresIn`, in seconds, when the adapter enforces one
   * in code: a longer `expiresIn` throws rather than being clamped (e.g. SigV4
   * presigned URLs on the S3 family and an Azure user-delegation SAS are capped
   * at 7 days; Dropbox temporary links at 4 hours). Omitted when there is no
   * code-enforced cap.
   */
  maxExpiresIn?: number;
}

/** See {@link SignedUrlCapability.expiry}. */
export type SignedUrlExpiry = "exact" | "provider" | "none";

/** How an adapter's {@link Adapter.signedUploadUrl} hands out direct uploads. */
export interface SignedUploadCapability {
  /**
   * `true` when `signedUploadUrl()` returns a presigned target a client can
   * upload to directly, without going through this process. `false` when it
   * always throws on this instance (no signing primitive, or a body-transforming
   * plugin that a direct upload would bypass) — upload through the instance
   * instead, as the `files-sdk/api` gateway's proxy path does.
   */
  supported: boolean;
  /**
   * `true` when a {@link SignUploadOptions.maxSize} is enforced server-side
   * (e.g. an S3 POST policy's `content-length-range`). When `false`, passing
   * `maxSize` throws rather than minting an unbounded URL.
   */
  maxSize: boolean;
  /**
   * `true` when a {@link SignUploadOptions.contentType} is bound into the
   * signature or policy. When `false`, passing `contentType` throws.
   */
  contentType: boolean;
  /** Hard upper bound on `expiresIn`, in seconds, when enforced in code. */
  maxExpiresIn?: number;
}

/**
 * Which {@link ListOptions.delimiter} values `list()` accepts: any non-empty
 * string, only `"/"` (folder-based providers), or none at all.
 */
export type DelimiterSupport = "any" | "slash" | false;

/** A provider-native conditional copy and the destination predicates it honors. */
export interface AdapterConditionalCopy {
  /** The implementation always checks the supplied source ETag. */
  readonly sourceEtag: true;
  /** Source and destination predicates settle atomically in one provider call. */
  readonly atomicSourceDestination: true;
  /** Whether `destination: { type: "create" }` is supported atomically. */
  readonly destinationCreate: boolean;
  /** Whether `destination: { type: "replace" }` is supported atomically. */
  readonly destinationReplace: boolean;
  run: (
    from: string,
    to: string,
    condition: CopyCondition,
    opts?: OperationOptions
  ) => Promise<void>;
}

/** Optional native conditional primitives supplied by an adapter. */
export interface AdapterConditionalOperations {
  create?: (
    key: string,
    body: Body,
    opts?: AdapterUploadOptions
  ) => Promise<ConditionalUploadResult>;
  replace?: (
    key: string,
    body: Body,
    etag: string,
    opts?: AdapterUploadOptions
  ) => Promise<ConditionalUploadResult>;
  exactRead?: (
    key: string,
    etag: string,
    opts?: AdapterDownloadOptions
  ) => Promise<StoredFile>;
  delete?: (
    key: string,
    etag: string,
    opts?: OperationOptions
  ) => Promise<void>;
  copy?: AdapterConditionalCopy;
}

/** Queryable native conditional-operation support. */
export interface ConditionalAdapterCapabilities {
  create: boolean;
  replace: boolean;
  exactRead: boolean;
  delete: boolean;
  copy: {
    sourceEtag: boolean;
    atomicSourceDestination: boolean;
    destinationCreate: boolean;
    destinationReplace: boolean;
  };
  /** Conditional multipart is intentionally outside the first API slice. */
  multipart: { create: false; replace: false };
}

/**
 * A queryable snapshot of what the underlying adapter can do, exposed via
 * {@link Files.capabilities}. Lets callers, AI tool wrappers, and validators
 * branch on capability up front instead of relying on a throw at call time
 * (e.g. skip `range` planning when `rangeRead` is `false`, or fall back to
 * `download()` when `signedUrl.supported` is `false`).
 *
 * Every field mirrors an operation the unified API actually exposes. Most come
 * straight from the adapter's {@link Adapter.capabilities} declaration (with
 * the conservative value for anything it leaves out); `resumable` and
 * `conditional` are derived from the methods that implement them. The
 * {@link Files} wrapper gates on this same snapshot, so it can't drift from
 * runtime behavior.
 */
export interface AdapterCapabilities {
  /** `upload({ cacheControl })` stores a Cache-Control header. */
  cacheControl: boolean;
  /** Native compare-and-set primitives. Derived from {@link Adapter.conditional}. */
  conditional: ConditionalAdapterCapabilities;
  /** Which `list({ delimiter })` values return common prefixes. */
  delimiter: DelimiterSupport;
  /**
   * The bucket-notification format this instance's provider sends, which
   * `files-sdk/events` parses, or `false` when it has none the SDK can read
   * (or none that's verified for this configuration).
   */
  events: EventCapability | false;
  /** `upload({ metadata })` persists arbitrary user metadata. */
  metadata: boolean;
  /**
   * A plain `url(key)` — no `expiresIn`, `responseContentDisposition`, or
   * `responseContentType` —
   * returns a permanent link (a `publicBaseUrl` / CDN URL, a public blob, a
   * public share link). Pass `expiresIn` to get an expiring one instead, which
   * needs {@link SignedUrlCapability.supported}.
   */
  publicUrl: boolean;
  /** `download({ range })` returns only the requested bytes. */
  rangeRead: boolean;
  /** `upload({ control })` pause-able / resumable uploads. Derived from {@link Adapter.resumableUpload}. */
  resumable: boolean;
  /** `copy()` runs server-side with no body re-transfer. Advisory; gates nothing. */
  serverSideCopy: boolean;
  /** How `signedUploadUrl()` hands out direct uploads. */
  signedUpload: SignedUploadCapability;
  /** How `url()` produces a download URL. */
  signedUrl: SignedUrlCapability;
  /** `upload({ onProgress })` reports byte-level progress from the adapter itself. */
  uploadProgress: boolean;
}

/**
 * What an adapter declares about itself as {@link Adapter.capabilities}. Every
 * field is optional and defaults to the conservative value — `false`, or
 * "unsupported" — so an adapter that says nothing never advertises a wrong
 * `true`. Declare it per instance: when a constructor option changes what the
 * adapter can do (a `publicBaseUrl`, an access mode, a client engine), the
 * declaration should reflect that instance's configuration.
 */
export interface AdapterCapabilityDeclaration {
  /**
   * `upload` stores {@link UploadOptions.cacheControl} on the object. Without
   * it, passing `cacheControl` throws before any provider call.
   */
  cacheControl?: boolean;
  /**
   * `list` honors {@link ListOptions.delimiter} by returning common prefixes in
   * {@link ListResult.prefixes}: `"any"` for any non-empty string, `"slash"`
   * for `"/"` only. Without it, passing a delimiter throws before any provider
   * call, rather than silently returning a flat list.
   */
  delimiter?: DelimiterSupport;
  /**
   * The bucket-notification format this provider sends (S3 `Records[]`, R2
   * Queue messages, GCS Pub/Sub, …), for `files-sdk/events`. Declare it only
   * when the provider is verified to send that format for this configuration:
   * an S3-compatible endpoint that may or may not send S3-shaped events
   * declares nothing, and callers opt in with `events({ format })`.
   */
  events?: EventCapability | false;
  /**
   * `upload` persists {@link UploadOptions.metadata}. Without it, a non-empty
   * `metadata` throws before any provider call rather than being dropped.
   */
  metadata?: boolean;
  /**
   * A plain `url(key)` returns a permanent link on this instance (a configured
   * `publicBaseUrl`, a public bucket or blob, a public share link). When
   * `url()` is also given `expiresIn`, the adapter must sign instead — or, if
   * it can't (`signedUrl.supported` is `false`), the call is refused before
   * the adapter is reached.
   */
  publicUrl?: boolean;
  /**
   * `download` honors {@link DownloadOptions.range} with a real byte-range
   * request. Without it, a `range` throws before any provider call rather than
   * downloading the whole object.
   */
  rangeRead?: boolean;
  /**
   * `copy` runs server-side, never re-transferring the body through this
   * process (S3 `CopyObject`, Azure `syncCopyFromURL`, a filesystem rename).
   * Advisory: it doesn't gate `copy()`, which works on every adapter.
   */
  serverSideCopy?: boolean;
  /**
   * What `signedUploadUrl` can do. Defaults to unsupported; `maxSize` and
   * `contentType` default to `false` when omitted.
   */
  signedUpload?: Partial<SignedUploadCapability> & { supported: boolean };
  /**
   * What `url` produces when it signs. Defaults to `{ supported: false,
   * expiry: "none" }`; when `supported` is `true`, `expiry` defaults to
   * `"exact"`, and `disposition` and `contentType` to `false`.
   */
  signedUrl?: Partial<SignedUrlCapability> & { supported: boolean };
  /**
   * `upload` reports byte-level progress by calling `opts.onProgress` itself
   * (a provider's native progress hook), so the wrapper defers to it. Without
   * it, the wrapper reports progress generically: byte-level for
   * `ReadableStream` bodies, start/finish for buffered ones.
   */
  uploadProgress?: boolean;
}

export interface Adapter<Raw = unknown> {
  readonly name: string;
  readonly raw: Raw;
  /**
   * What this adapter instance can do — see {@link AdapterCapabilityDeclaration}.
   * Surfaced (with `resumable` and `conditional` derived from the methods
   * below) through {@link Files.capabilities}, and gated on by the
   * {@link Files} wrapper before any provider call. Omit it and every
   * capability reads as unsupported.
   */
  readonly capabilities?: AdapterCapabilityDeclaration;
  /**
   * Native conditional primitives. Omitting an operation means it cannot be
   * implemented atomically and the public call fails before provider I/O.
   */
  readonly conditional?: AdapterConditionalOperations;
  upload: (
    key: string,
    body: Body,
    opts?: Omit<UploadOptions, "condition">
  ) => Promise<UploadResult>;
  /**
   * Download an object's body and metadata. When {@link DownloadOptions.range}
   * is set, adapters that declare {@link AdapterCapabilityDeclaration.rangeRead} must return
   * only the requested bytes, with `size` set to the range length.
   */
  download: (key: string, opts?: AdapterDownloadOptions) => Promise<StoredFile>;
  /**
   * Fetch metadata only — a {@link FileInfo}, with no body. Must not transfer
   * the object's bytes.
   */
  head: (key: string, opts?: OperationOptions) => Promise<FileInfo>;
  /**
   * Check whether `key` exists without fetching its body.
   *
   * Returns `true` when the object exists, `false` when the provider reports
   * `NotFound`, and rethrows every other error (permissions, transport
   * failures, bad credentials, etc.).
   */
  exists: (key: string, opts?: OperationOptions) => Promise<boolean>;
  delete: (key: string, opts?: OperationOptions) => Promise<void>;
  /**
   * Delete many keys in one call. Optional: when an adapter omits it, the
   * SDK fans out to `delete()` with bounded concurrency. Adapters that
   * implement it should use a native bulk primitive where one exists, and
   * stop between requests once {@link AdapterDeleteManyOptions.signal}
   * aborts.
   */
  deleteMany?: (
    keys: string[],
    opts?: AdapterDeleteManyOptions
  ) => Promise<DeleteManyResult>;
  copy: (from: string, to: string, opts?: OperationOptions) => Promise<void>;
  /**
   * Move (rename) `from` to `to`. Optional: when an adapter omits it, the SDK
   * falls back to `copy()` then `delete()`. Adapters should implement it when
   * the provider has a native rename that's atomic or avoids re-transferring
   * the body (the local filesystem, FTP, SFTP) — the copy+delete fallback on
   * those round-trips the bytes.
   */
  move?: (from: string, to: string, opts?: OperationOptions) => Promise<void>;
  list: (opts?: ListOptions) => Promise<ListResult>;
  /**
   * Return a URL the caller can use to fetch `key`.
   *
   * Adapters return the most direct URL they can produce:
   *
   * - **S3 / R2 (HTTP) / MinIO / DigitalOcean Spaces / Storj / Hetzner / Akamai / Backblaze B2 / Wasabi / Tigris** sign a `GetObject` request — the URL
   *   expires after `opts.expiresIn` seconds (or the adapter's default,
   *   typically 3600). If the adapter was constructed with
   *   `publicBaseUrl`, a plain `url(key)` is built against that origin
   *   instead and does not expire; an `expiresIn` or
   *   `responseContentDisposition` still signs.
   * - **R2 (binding)** uses `publicBaseUrl` if configured, falls back to
   *   HTTP signing if HTTP credentials were also passed (hybrid mode),
   *   and otherwise throws.
   * - **Vercel Blob (public)** returns the permanent CDN URL. It never sees
   *   an `expiresIn`: it declares `signedUrl.supported: false`, so
   *   {@link Files} refuses one with `Unsupported` first.
   * - **Vercel Blob (private)** mints a Vercel Signed URL (presigned GET)
   *   scoped to the key, honoring `expiresIn`.
   *
   * An adapter that declares {@link AdapterCapabilityDeclaration.signedUrl}
   * `supported: false` is never called with `expiresIn` — the wrapper refuses
   * it before any provider I/O.
   *
   * **Keys are passed raw.** The built-in adapters build URLs against a
   * `publicBaseUrl` (or Vercel Blob's fast path) by `encodeURIComponent`-ing
   * each `/`-separated key segment and neutralizing `.` / `..` segments so
   * they can't resolve as path traversal; a custom adapter should do the
   * same. A key that is already percent-encoded is encoded again (`%20`
   * becomes `%2520`).
   */
  url: (key: string, opts?: UrlOptions) => Promise<string>;
  signedUploadUrl: (
    key: string,
    opts: SignUploadOptions
  ) => Promise<SignedUpload>;
  /**
   * Build a {@link ResumableDriver} for a pause-able / resumable upload of
   * `key`. Optional: only adapters whose provider exposes a resumable or
   * multipart-with-listable-parts primitive implement it. When omitted, an
   * `upload()` call that passes {@link UploadOptions.control} throws an
   * unsupported-operation error before any provider call (mirroring the
   * `rangeRead` gate). The returned driver is synchronous to
   * construct; it establishes the provider session lazily in `begin()`.
   */
  resumableUpload?: (
    key: string,
    opts: ResumableDriverOptions
  ) => ResumableDriver;
}

/** The public {@link Files} method a hook event describes. */
export type FilesActionType =
  | "upload"
  | "download"
  | "head"
  | "exists"
  | "delete"
  | "copy"
  | "move"
  | "list"
  | "url"
  | "signedUploadUrl"
  | "abortUpload";

type WriteActionType = Extract<
  FilesActionType,
  "upload" | "delete" | "copy" | "move" | "signedUploadUrl" | "abortUpload"
>;

/**
 * Delivered to {@link FilesHooks.onAction} once when a public operation
 * settles — on success and on failure. The array form of an operation reports
 * the caller's `keys` and emits a single event carrying the aggregated
 * `result` (any per-item failures live in that result's `errors`); the single
 * form reports `key`, or `from` / `to` for `copy` and `move`. Keys are always
 * the ones the caller passed, never the internal prefixed path.
 */
export interface FilesActionEvent {
  type: FilesActionType;
  /** Conditional primitive used, without exposing its ETag predicate. */
  condition?: ConditionalActionType;
  /** Caller-facing key, for single-key operations. */
  key?: string;
  /** Caller-facing keys, for the array form. */
  keys?: string[];
  /** `copy` source / destination, as passed by the caller. */
  from?: string;
  to?: string;
  status: "success" | "error";
  /** The resolved value, on success. */
  result?: unknown;
  /** The error, on failure — also delivered to {@link FilesHooks.onError}. */
  error?: FilesError;
  /** Wall-clock duration of the public call, in milliseconds. */
  durationMs: number;
  /**
   * A provenance {@link Receipt} for the call, present **only** when the
   * `receipts` option is on and `type` is a mutating verb (`upload`, `delete`,
   * `copy`, `move`) that **succeeded**. Absent on reads, on failures, on
   * `signedUploadUrl`, and on every instance with receipts off — so an existing
   * `onAction` consumer that never opted in sees the exact payload it always
   * has. See {@link FilesOptions.receipts}.
   */
  receipt?: Receipt;
}

/**
 * Delivered to {@link FilesHooks.onError} when a public call rejects, just
 * before the matching `onAction({ status: "error" })`. Partial failures
 * collected in a bulk result's `errors[]` are not rejections and do not fire
 * it.
 */
export interface FilesErrorEvent {
  type: FilesActionType;
  condition?: ConditionalActionType;
  key?: string;
  keys?: string[];
  from?: string;
  to?: string;
  error: FilesError;
  durationMs: number;
}

/**
 * Delivered to {@link FilesHooks.onRetry} each time the SDK schedules a retry
 * for a single-operation call. Not fired on the first attempt, for
 * non-retryable errors, or for stream uploads (which never retry). A bulk
 * call's own per-item verb does not retry, so it never fires it — but a
 * sub-operation a plugin re-routes an item to (e.g. `softDelete()` turning a
 * bulk `delete` into a `move`) runs the full single-operation path, so it
 * does retry and fires `onRetry`.
 */
export interface FilesRetryEvent {
  type: FilesActionType;
  condition?: ConditionalActionType;
  key?: string;
  from?: string;
  to?: string;
  /** The retry about to be scheduled — `1` is the first retry. */
  attempt: number;
  /** Total retries allowed for this call. */
  maxRetries: number;
  /** Milliseconds the SDK will wait before that attempt. */
  delayMs: number;
  /** The error that triggered the retry. */
  error: FilesError;
}

/**
 * Observability callbacks for a {@link Files} instance, passed as
 * `new Files({ hooks })`. Each mirrors the lightweight
 * {@link UploadOptions.onProgress} style — caller-facing payloads, no internal
 * adapter detail — and is fire-and-forget: the SDK calls it but does not await
 * it, and a hook that throws can never fail the operation it observes.
 */
export interface FilesHooks {
  onAction?: (event: FilesActionEvent) => void;
  onError?: (event: FilesErrorEvent) => void;
  onRetry?: (event: FilesRetryEvent) => void;
}

export interface FilesOptions<A extends Adapter> extends OperationOptions {
  adapter: A;
  prefix?: string;
  /**
   * When `true`, block every write surface on this instance (`upload`,
   * `delete`, `copy`, `move`, `signedUploadUrl`, `abortUpload`, and the write
   * helpers on `file(key)`) with `FilesError("ReadOnly", ...)`.
   */
  readonly?: boolean;
  /** Observability callbacks — see {@link FilesHooks}. */
  hooks?: FilesHooks;
  /**
   * Opt into provenance {@link Receipt}s for mutating calls (`upload`, `delete`,
   * `copy`, `move`). **Off by default** — when unset or `false`, the instance
   * behaves exactly as before: no receipt is built and nothing is hashed.
   *
   * - `true` — attach a {@link Receipt} (without `sha256`) to the success
   *   {@link FilesActionEvent} of each mutating call. Every field is derived
   *   from work the SDK already does, so this adds no per-call cost.
   * - `{ sha256: true }` — additionally fingerprint the upload body, taken
   *   **as passed to `upload()`** (before any plugin transform). This is the one
   *   field with a real per-call cost, so it stays off until asked for by name.
   *   The `sha256` is present only on an `upload` of a buffered body; a
   *   streaming upload (which the SDK never buffers) omits it. With a
   *   body-transforming plugin (`encryption`, `compression`) the stored bytes
   *   differ from this hash, but it matches what `download` returns.
   *
   * Receipts ride on the existing {@link FilesHooks.onAction} event as an
   * additive `receipt` field, so reading them is `new Files({ receipts: true,
   * hooks: { onAction: (e) => e.receipt && record(e.receipt) } })` — no new
   * operation, callback, or return-shape change.
   */
  receipts?: boolean | { sha256?: boolean };
  /**
   * Ordered list of {@link FilesPlugin}s wrapping this instance. `plugins[0]`
   * is the outermost layer of the onion. For plugins that add methods via
   * `extend`, use {@link createFiles} so the new surface shows up on the type.
   */
  plugins?: readonly FilesPlugin[];
}

export interface FileHandle {
  readonly key: string;
  upload: {
    (
      body: Body,
      opts: ConditionalUploadOptions
    ): Promise<ConditionalUploadResult>;
    (body: Body, opts?: UploadOptions): Promise<UploadResult>;
  };
  download: (opts?: DownloadOptions) => Promise<StoredFile>;
  head: (opts?: OperationOptions) => Promise<FileInfo>;
  exists: (opts?: OperationOptions) => Promise<boolean>;
  delete: (opts?: DeleteOptions) => Promise<void>;
  url: (opts?: UrlOptions) => Promise<string>;
  signedUploadUrl: (opts: SignUploadOptions) => Promise<SignedUpload>;
  copyTo: (destinationKey: string, opts?: CopyOptions) => Promise<void>;
  copyFrom: (sourceKey: string, opts?: CopyOptions) => Promise<void>;
  /** Move this key to `destinationKey`. See {@link Files.move}. */
  moveTo: (destinationKey: string, opts?: OperationOptions) => Promise<void>;
  /** Move `sourceKey` onto this key. See {@link Files.move}. */
  moveFrom: (sourceKey: string, opts?: OperationOptions) => Promise<void>;
}

/**
 * The {@link FilesOperation} variants that carry a native conditional
 * predicate (an `upload` / `copy` / `delete` ETag or create check, or an exact
 * read), told apart by `mode`. The predicate is a capability boundary: a
 * plugin may transform the rest of the op, but every `next()` must hand the
 * predicate on unchanged. See {@link isConditionalOperation}.
 */
export type ConditionalFilesOperation =
  | {
      kind: "upload";
      mode: "create";
      key: string;
      body: Body;
      options?: AdapterUploadOptions;
    }
  | {
      kind: "upload";
      mode: "replace";
      etag: string;
      key: string;
      body: Body;
      options?: AdapterUploadOptions;
    }
  | {
      kind: "download";
      mode: "exact";
      etag: string;
      key: string;
      options?: AdapterDownloadOptions;
    }
  | {
      kind: "delete";
      mode: "match";
      etag: string;
      key: string;
      options?: OperationOptions;
    }
  | {
      kind: "copy";
      mode: "conditional";
      from: string;
      to: string;
      source: { etag: string };
      destination: UploadCondition;
      options?: OperationOptions;
    };

/**
 * A single in-flight operation handed to a {@link FilesPlugin}. One variant per
 * public verb (mirroring {@link FilesActionType}, except `abortUpload`, which
 * reports through the hooks but never reaches a `wrap`), carrying the
 * caller-facing, **un-prefixed** inputs — a plugin never sees the internal
 * prefixed path, the same rule {@link FilesHooks} follow.
 *
 * The array form of `upload` / `download` / `head` / `exists` / `delete` fans
 * out to one op per item, each marked `bulk: true`, so a plugin can tell a
 * single call from one element of a batch. `copy`, `move`, `list`, `url`, and
 * `signedUploadUrl` have no array form and are always single.
 */
export type FilesOperation =
  | ConditionalFilesOperation
  | {
      kind: "upload";
      mode?: undefined;
      key: string;
      body: Body;
      options?: Omit<UploadOptions, "condition">;
      bulk?: true;
    }
  | {
      kind: "download";
      mode?: undefined;
      key: string;
      options?: AdapterDownloadOptions;
      bulk?: true;
    }
  | { kind: "head"; key: string; options?: OperationOptions; bulk?: true }
  | { kind: "exists"; key: string; options?: OperationOptions; bulk?: true }
  | {
      kind: "delete";
      mode?: undefined;
      key: string;
      options?: OperationOptions;
      bulk?: true;
    }
  | {
      kind: "copy";
      mode?: undefined;
      from: string;
      to: string;
      options?: OperationOptions;
    }
  | { kind: "move"; from: string; to: string; options?: OperationOptions }
  | { kind: "list"; options?: ListOptions }
  | { kind: "url"; key: string; options?: UrlOptions }
  | { kind: "signedUploadUrl"; key: string; options?: SignUploadOptions };

/** Whether an operation carries a native conditional predicate. */
export const isConditionalOperation = (
  op: FilesOperation
): op is ConditionalFilesOperation =>
  (op.kind === "upload" && (op.mode === "create" || op.mode === "replace")) ||
  (op.kind === "download" && op.mode === "exact") ||
  (op.kind === "delete" && op.mode === "match") ||
  (op.kind === "copy" && op.mode === "conditional");

/**
 * The value a given {@link FilesOperation} resolves to — the result map that
 * keeps a plugin's `wrap` / `next` fully typed per verb. Mirrors the return
 * type of the matching {@link Files} method; `delete` / `copy` / `move` resolve
 * to no value (`undefined`).
 */
export type OperationResult<O extends FilesOperation> = O extends {
  kind: "upload";
}
  ? O extends { mode: "create" | "replace" }
    ? ConditionalUploadResult
    : UploadResult
  : O extends { kind: "download" }
    ? StoredFile
    : O extends { kind: "head" }
      ? FileInfo
      : O extends { kind: "exists" }
        ? boolean
        : O extends { kind: "list" }
          ? ListResult
          : O extends { kind: "url" }
            ? string
            : O extends { kind: "signedUploadUrl" }
              ? SignedUpload
              : undefined;

/**
 * Continue inward through the plugin onion. Call it from a `wrap` to run the
 * next plugin (and ultimately the real operation), optionally passing a
 * transformed op. For a single operation `next` is retry-wrapped, so calling it
 * more than once re-enters the retry loop.
 */
export type PluginNext = <O extends FilesOperation>(
  op: O
) => Promise<OperationResult<O>>;

/**
 * An opt-in extension to a {@link Files} instance, passed as
 * `new Files({ plugins: [...] })`. Plugins compose as an **ordered onion** —
 * `plugins[0]` is outermost — and offer two independent capabilities:
 *
 * - `wrap` intercepts every operation: transform the op, veto it by throwing,
 *   or observe it. This is the interceptable superset of {@link FilesHooks},
 *   which can only observe. Reach for {@link handlers} to author a per-verb
 *   `wrap` with auto-passthrough instead of a raw one.
 * - `extend` contributes new namespaced surface (e.g. `files.usage()`). It runs
 *   once at construction against the fully-wrapped instance, so an extension
 *   method that calls back into `files.upload(...)` also goes through the onion.
 *   Use {@link createFiles} to surface the added methods on the static type.
 *
 * Plugins run **inside** the `onAction` / `onError` hooks but **outside** retry
 * and prefixing: a `wrap` runs once on caller-facing keys, and retries resend
 * whatever body it produced.
 */
export interface FilesPlugin<
  Ext extends Record<string, unknown> = Record<never, never>,
> {
  /** Identifies the plugin in collision errors and diagnostics. */
  readonly name: string;
  /** Tier A/B: wrap any operation. Call `next` to continue inward. */
  wrap?: <O extends FilesOperation>(
    op: O,
    next: PluginNext
  ) => Promise<OperationResult<O>>;
  /** Tier C: contribute namespaced surface. The only part that changes the type. */
  extend?: (files: Files) => Ext;
  /**
   * Narrow what the instance advertises through {@link Files.capabilities}.
   * Receives the snapshot so far — the adapter-derived flags, already folded
   * through every earlier plugin's hook in `plugins` order — and returns the
   * snapshot to advertise. A body-transforming plugin uses it to turn off what
   * it can't honor end to end: `signedUrl.supported` (a presigned URL would
   * serve the stored, transformed bytes), `signedUpload.supported` (a direct
   * upload would skip the transform), and `rangeRead` (a byte range of the
   * stored bytes isn't a range of the caller's), so gateways and callers that
   * branch on capabilities pick the path that works instead of hitting a
   * fail-closed throw.
   *
   * The core also gates on the narrowed snapshot: an option a plugin turns
   * off (`range`, `metadata`, `cacheControl`, `control`, `delimiter`, an
   * `expiresIn` on `url()`) is refused before any plugin's `wrap` runs, with
   * an error naming the plugin — whether or not that plugin wraps anything.
   *
   * Return a new object rather than mutating the argument. Only narrow — the
   * hook changes what is advertised, not what the adapter can do, so widening
   * a flag the core gates on doesn't make that option work. Carried into
   * {@link Files.readonly} clones with the rest of the plugin.
   */
  capabilities?: (caps: AdapterCapabilities) => AdapterCapabilities;
  /**
   * Map a provider storage event (from `files-sdk/events`) into what this
   * plugin's callers see: rewrite it, or return `null` to drop it. Receives the
   * event with the instance `prefix` already stripped, folded through every
   * plugin inside this one first (`plugins` order reversed, innermost first, the
   * way the stored bytes travel back out). A plugin that stores keys or bytes
   * its callers never addressed uses it: `dedup()` drops its content-addressed
   * blobs, `encryption()` / `compression()` clear `size` (the stored size, not
   * the caller's), `versioning()` / `softDelete()` drop their own prefixes.
   * Events from the gateway or this instance's own writes are already
   * caller-facing and skip it.
   */
  event?: (event: FileEvent) => FileEvent | null;
}

/**
 * A per-verb handler map for {@link handlers}: list only the operations you
 * care about, each typed to its own op and `next`. Verbs you omit pass straight
 * through untouched.
 */
export type PluginHandlers = {
  [K in FilesOperation["kind"]]?: (
    op: Extract<FilesOperation, { kind: K }>,
    next: (
      op: Extract<FilesOperation, { kind: K }>
    ) => Promise<OperationResult<Extract<FilesOperation, { kind: K }>>>
  ) => Promise<OperationResult<Extract<FilesOperation, { kind: K }>>>;
};

// Internal, non-generic working types for folding the onion. The public
// `wrap` / `PluginNext` are generic for authoring ergonomics, but a generic
// function can't be stored in an array or folded without per-call type
// parameters, so we erase to these inside the engine — the op stays the full
// `FilesOperation` union and the result the union of every verb's result —
// and restore the per-verb pairing at the boundary.
type AnyOperationResult = OperationResult<FilesOperation>;

type InternalNext = (op: FilesOperation) => Promise<AnyOperationResult>;

type InternalWrap = (
  op: FilesOperation,
  next: InternalNext
) => Promise<AnyOperationResult>;

/** Distribute a union into the intersection of its members. */
type UnionToIntersection<U> = (
  U extends unknown ? (k: U) => void : never
) extends (k: infer I) => void
  ? I
  : never;

/**
 * The combined surface every plugin's `extend` contributes, as one
 * intersection — what {@link createFiles} grafts onto the {@link Files} type.
 */
export type ExtensionsOf<P extends readonly FilesPlugin[]> =
  UnionToIntersection<
    {
      [K in keyof P]: NonNullable<P[K]["extend"]> extends (
        files: Files
      ) => infer E
        ? E
        : unknown;
    }[number]
  >;

// Catch the obviously-broken cases at the SDK boundary so callers get a
// useful error from us instead of an opaque provider 400. We deliberately
// don't try to be exhaustive (length, allowed characters, leading slashes)
// — those rules differ across S3/R2/Vercel and we'd rather surface real
// provider errors than enforce the strictest superset.
//
// Every rejection here (and in the other SDK-side gates) is `permanent`: the
// identical call can only fail the same way, so it's neither retried nor —
// under `failover()` — re-sent to another backend.
const assertValidKey = (key: string, label = "key"): void => {
  if (!isString(key) || key.length === 0) {
    throw new FilesError("Invalid", `${label} must be a non-empty string`);
  }

  if (key.includes("\0")) {
    throw new FilesError("Invalid", `${label} must not contain null bytes`);
  }
};

const isPositiveInteger = (value: number): boolean =>
  Number.isSafeInteger(value) && value > 0;

/**
 * Reject a count, size, or lifetime option that isn't a positive integer.
 * Left unchecked, each one fails somewhere far from the call: a `limit` of
 * `-1` drops the last key of a walk, an `expiresIn` of `0` signs a URL that is
 * dead on arrival, a fractional `partSize` slices empty parts forever. Absent
 * (`undefined`) means "use the default" and passes.
 */
const assertPositiveInteger = (
  value: number | undefined,
  label: string,
  unit?: string
): void => {
  if (value === undefined || isPositiveInteger(value)) {
    return;
  }

  throw new FilesError(
    "Invalid",
    `${label} must be a positive integer${unit ? ` number of ${unit}` : ""}; got ${String(value)}`
  );
};

const assertValidMultipartOptions = (
  multipart: UploadOptions["multipart"]
): void => {
  if (!isObject(multipart)) {
    return;
  }

  assertPositiveInteger(multipart.partSize, "multipart.partSize", "bytes");
  assertPositiveInteger(multipart.concurrency, "multipart.concurrency");
};

/**
 * Reject size bounds that can't be signed. `JSON.stringify` writes `NaN` and
 * `Infinity` as `null`, so in an upload policy they are a form nobody can use,
 * or no limit at all.
 */
const assertValidSizeBounds = (opts: SignUploadOptions | undefined): void => {
  const maxSize = opts?.maxSize;
  const minSize = opts?.minSize;

  for (const [label, bound] of Object.entries({ maxSize, minSize })) {
    if (bound !== undefined && !(Number.isSafeInteger(bound) && bound >= 0)) {
      throw new FilesError(
        "Invalid",
        `${label} must be a non-negative integer number of bytes; got ${String(bound)}`
      );
    }
  }

  if (maxSize !== undefined && minSize !== undefined && minSize > maxSize) {
    throw new FilesError(
      "Invalid",
      `minSize (${minSize}) must not be more than maxSize (${maxSize})`
    );
  }
};

/**
 * A `responseContentType` must be exactly one media type: it becomes a
 * response header, so a list (`image/png, text/html`, which browsers read as
 * HTML), a control character, or a non-ASCII one is refused rather than
 * signed.
 */
const assertMediaTypeOption = (value: string | undefined): void => {
  if (value !== undefined && !isSingleMediaType(value)) {
    throw new FilesError(
      "Invalid",
      `responseContentType must be exactly one media type, in ASCII (e.g. "application/pdf"); got ${JSON.stringify(value)}`
    );
  }
};

/**
 * The option-value checks for one operation, shared by the gate that runs
 * before any plugin and the inner verbs that catch a value a plugin injects.
 */
const assertValidOperationOptions = (op: FilesOperation): void => {
  if (op.kind === "upload") {
    const opts: UploadOptions | undefined = op.options;
    assertValidMultipartOptions(opts?.multipart);
  } else if (op.kind === "list") {
    assertPositiveInteger(op.options?.limit, "limit");
  } else if (op.kind === "url" || op.kind === "signedUploadUrl") {
    assertPositiveInteger(op.options?.expiresIn, "expiresIn", "seconds");

    if (op.kind === "url") {
      assertMediaTypeOption(op.options?.responseContentType);
    }
  }
};

const assertCanonicalStrongEtag: (
  etag: unknown,
  label?: string
) => asserts etag is string = (etag, label = "etag") => {
  if (!isString(etag)) {
    throw new FilesError(
      "Invalid",
      `${label} must be a canonical bare strong ETag`
    );
  }

  const invalidLength = etag.length === 0 || etag.length > 1024;
  const invalidForm = etag === "*" || etag.startsWith("W/");
  let invalidCharacter = false;

  if (!invalidLength) {
    for (const character of etag) {
      const code = character.codePointAt(0) ?? 0;

      if (code < 0x21 || code > 0x7e || code === 0x22 || code === 0x2c) {
        invalidCharacter = true;
        break;
      }
    }
  }

  if (!(invalidLength || invalidForm || invalidCharacter)) {
    return;
  }

  throw new FilesError(
    "Invalid",
    `${label} must be a canonical bare strong ETag`
  );
};

const assertConditionalUploadResult: (
  result: unknown
) => asserts result is ConditionalUploadResult = (result) => {
  if (!(isObject(result) && "etag" in result)) {
    throw new FilesError(
      "Provider",
      "a conditional upload must return its new canonical strong ETag",
      undefined,
      { permanent: true }
    );
  }

  try {
    assertCanonicalStrongEtag(result.etag);
  } catch (error) {
    throw new FilesError(
      "Provider",
      "a conditional upload must return its new canonical strong ETag",
      error,
      { permanent: true }
    );
  }
};

const toAdapterUploadOptions = (
  opts: UploadOptions | undefined
): AdapterUploadOptions | undefined => {
  if (!opts) {
    return;
  }

  // oxlint-disable-next-line sonarjs/no-unused-vars -- destructure-omit keeps public-only conditional controls out of the adapter contract
  const {
    condition: _condition,
    control: _control,
    multipart: _multipart,
    ...adapterOptions
  } = opts;

  return adapterOptions;
};

const toAdapterDownloadOptions = (
  opts: DownloadOptions | undefined
): AdapterDownloadOptions | undefined => {
  if (!opts) {
    return;
  }

  // oxlint-disable-next-line sonarjs/no-unused-vars -- condition is a first-class operation field, never an adapter option
  const { condition: _condition, ...adapterOptions } = opts;

  return adapterOptions;
};

// Strip only the predicate: `condition` is a first-class operation field, but
// every other option keeps flowing to plugins (`op.options`) and adapters
// exactly as it did before conditional operations existed, so a custom
// adapter or third-party plugin that reads its own extra field still sees it.
const toOperationOptions = (
  opts: (OperationOptions & { condition?: unknown }) | undefined
): OperationOptions | undefined => {
  if (!opts) {
    return;
  }

  // oxlint-disable-next-line sonarjs/no-unused-vars -- destructure-omit keeps the predicate out of the options bag
  const { condition: _condition, ...operationOptions } = opts;

  return operationOptions;
};

const invalidCondition = (operation: string): never => {
  throw new FilesError("Invalid", `${operation} condition is malformed`);
};

// The snapshots take the option's declared type but still validate the value
// at runtime: they sit on the SDK boundary, where an untyped (JS) caller can
// hand over anything, and a malformed predicate must fail closed rather than
// reach a provider as an unconditional write.
const snapshotUploadCondition = (
  condition: UploadOptions["condition"]
): UploadCondition | undefined => {
  if (condition === undefined) {
    return;
  }

  if (!isObject(condition)) {
    return invalidCondition("upload");
  }

  if (condition.type === "create") {
    return { type: "create" };
  }

  if (condition.type !== "replace") {
    return invalidCondition("upload");
  }

  assertCanonicalStrongEtag(condition.etag);

  return { etag: condition.etag, type: "replace" };
};

const snapshotEtagCondition = (
  condition: DownloadOptions["condition"] | DeleteOptions["condition"],
  operation: "delete" | "download"
): { etag: string } | undefined => {
  if (condition === undefined) {
    return;
  }

  if (!isObject(condition)) {
    return invalidCondition(operation);
  }

  assertCanonicalStrongEtag(condition.etag);

  return { etag: condition.etag };
};

const snapshotCopyCondition = (
  condition: CopyOptions["condition"]
): CopyCondition | undefined => {
  if (condition === undefined) {
    return;
  }

  if (!isObject(condition)) {
    return invalidCondition("copy");
  }

  const { destination, source } = condition;

  if (!(isObject(destination) && isObject(source))) {
    return invalidCondition("copy");
  }

  assertCanonicalStrongEtag(source.etag, "source etag");

  if (destination.type === "create") {
    return {
      destination: { type: "create" },
      source: { etag: source.etag },
    };
  }

  if (destination.type !== "replace") {
    return invalidCondition("copy");
  }

  assertCanonicalStrongEtag(destination.etag, "destination etag");

  return {
    destination: { etag: destination.etag, type: "replace" },
    source: { etag: source.etag },
  };
};

const assertNoBulkCondition = (
  operation: string,
  values: readonly unknown[]
): void => {
  // `condition: undefined` is how a spread of shared options spells "absent"
  // — treat it the same way the single-key snapshots do, not as a predicate.
  const hasCondition = values.some(
    (value) =>
      isObject(value) && "condition" in value && value.condition !== undefined
  );

  if (!hasCondition) {
    return;
  }

  throw new FilesError(
    "Invalid",
    `${operation} does not support conditional predicates`
  );
};

const assertConditionalUploadOptions = (
  opts: UploadOptions | undefined
): void => {
  // `multipart: false` is the documented opt-out, not a request — only an
  // actual multipart ask (or a resumable control) is incompatible.
  if (opts?.control === undefined && !isMultipartRequested(opts?.multipart)) {
    return;
  }

  throw new FilesError(
    "Invalid",
    "conditional uploads do not support multipart or resumable controls"
  );
};

/**
 * The SHA-256 to stamp on a single `upload`'s receipt, or `undefined` when the
 * body is a stream the SDK won't buffer, or reading/hashing it fails. This is
 * the **only** per-call cost the receipts feature can incur; `Files#action`
 * calls it on the success path, and only when `receipts: { sha256: true }` is
 * set. A read or digest error degrades to no fingerprint rather than
 * rejecting — a receipt must never break the upload it describes.
 */
const uploadSha256 = async (body: Body): Promise<string | undefined> => {
  try {
    const bytes = await bufferedBodyBytes(body);

    return bytes === undefined ? undefined : await sha256Hex(bytes);
  } catch {
    return undefined;
  }
};

const unreachableOperation = (_op: never): never => {
  throw new FilesError("Invalid", "unsupported Files operation");
};

/**
 * The identity of a conditional operation's predicate — family, mode, and
 * every ETag — as one string, so a candidate a plugin hands to `next()` can
 * be compared to the root in a single equality check. Plain serialization:
 * the root's ETags were validated when they were snapshotted, and any change
 * a plugin makes (including to an invalid value) shows up as a mismatch.
 */
const conditionalOperationFingerprint = (
  op: ConditionalFilesOperation
): string => {
  switch (op.kind) {
    case "upload": {
      return op.mode === "replace"
        ? JSON.stringify(["upload", "replace", op.etag])
        : JSON.stringify(["upload", "create"]);
    }

    case "download": {
      return JSON.stringify(["download", "exact", op.etag]);
    }

    case "delete": {
      return JSON.stringify(["delete", "match", op.etag]);
    }

    // `copy` is the only conditional kind left, so it needs no case of its own
    // (and there's no unreachable arm to leave untested).
    default: {
      return op.destination.type === "replace"
        ? JSON.stringify([
            "copy",
            "conditional",
            op.source.etag,
            "replace",
            op.destination.etag,
          ])
        : JSON.stringify(["copy", "conditional", op.source.etag, "create"]);
    }
  }
};

const assertNoRelativeSegments = (key: string, label = "key"): void => {
  if (hasDotSegment(key)) {
    throw new FilesError(
      "Invalid",
      `${label} must not contain . or .. path segments`
    );
  }
};

/**
 * Why an `expiresIn` is refused on an adapter that can't sign: its `url()`
 * would hand back a permanent link that silently ignores the request.
 */
const EXPIRING_URL_UNSUPPORTED =
  "an expiring url() (`expiresIn`) is not supported by";

/**
 * Why a `responseContentType` is refused on an adapter that can't bind one:
 * its URL would serve the stored type, silently dropping the override.
 */
const URL_CONTENT_TYPE_UNSUPPORTED =
  "`responseContentType` (a Content-Type override bound into a signed URL) is not supported by";

/** One option's gate against {@link Files.capabilities}, before any plugin runs. */
interface CapabilityCheck {
  allows: (caps: AdapterCapabilities) => boolean;
  /** The refusal, completed with "this adapter" or the plugin's name. */
  unsupported: string;
  /** Builds the error, when it's branded; a plain `Unsupported` otherwise. */
  refuse?: (message: string) => FilesError;
}

/**
 * Keys per native bulk-delete call when the constructor `signal` or `timeout`
 * can cut the delete short. 1000 is the per-request cap of S3
 * `DeleteObjects`, Supabase, and the R2 Workers binding, so each slice is one
 * provider call on those.
 */
const NATIVE_DELETE_SLICE = 1000;

const normalizeDelimiterSupport = (
  declared: DelimiterSupport | undefined
): DelimiterSupport =>
  declared === "any" || declared === "slash" ? declared : false;

/** Whether `delimiter` is one a `list()` with this support level accepts. */
const delimiterAllowed = (
  support: DelimiterSupport,
  delimiter: string
): boolean => support === "any" || (support === "slash" && delimiter === "/");

const normalizeSignedUrl = (
  declared: AdapterCapabilityDeclaration["signedUrl"]
): SignedUrlCapability => {
  if (declared?.supported !== true) {
    return {
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    };
  }

  return {
    contentType: declared.contentType === true,
    disposition: declared.disposition === true,
    expiry: declared.expiry ?? "exact",
    ...(declared.maxExpiresIn !== undefined && {
      maxExpiresIn: declared.maxExpiresIn,
    }),
    supported: true,
  };
};

const normalizeSignedUpload = (
  declared: AdapterCapabilityDeclaration["signedUpload"]
): SignedUploadCapability => {
  if (declared?.supported !== true) {
    return { contentType: false, maxSize: false, supported: false };
  }

  return {
    contentType: declared.contentType === true,
    maxSize: declared.maxSize === true,
    ...(declared.maxExpiresIn !== undefined && {
      maxExpiresIn: declared.maxExpiresIn,
    }),
    supported: true,
  };
};

// Normalize the prefix the same way the rest of the SDK treats keys: no
// leading slash (S3/R2 store `/users/x` under a literal empty-named folder,
// which is never what callers want), and no trailing slash so we control the
// single separator when joining. `"/users/"`, `"users/"`, and `"users"` all
// collapse to `"users"`.
const normalizePrefix = (prefix: string | undefined): string => {
  if (prefix === undefined) {
    return "";
  }

  if (!isString(prefix)) {
    throw new FilesError("Invalid", "prefix must be a string");
  }

  // The `(?<!\/)` before the trailing-slash run anchors each match to the
  // first slash of the run, so the engine can't re-attempt at every slash —
  // that backtracking is what makes a bare `\/+$` polynomial (ReDoS) on input
  // like `"users////…"`.
  const normalized = prefix.replaceAll(/^\/+|(?<!\/)\/+$/gu, "");

  // `""` and an all-slash prefix (`"/"`) both mean "no prefix", the same as
  // leaving the option out — common when it comes from an optional env var.
  if (normalized === "") {
    return "";
  }

  assertValidKey(normalized, "prefix");
  assertNoRelativeSegments(normalized, "prefix");

  return normalized;
};

/**
 * The caller-facing identity of an operation, shared by the action wrapper
 * (for `onAction` / `onError`) and {@link Files.#run} (for `onRetry`). Holds
 * only what the hook payloads expose — public keys, never internal paths.
 */
interface ActionContext {
  type: FilesActionType;
  condition?: ConditionalActionType;
  key?: string;
  keys?: string[];
  from?: string;
  to?: string;
}

/**
 * Resolve to `undefined` once a value-less provider call settles. The adapter
 * contract types `delete` / `copy` / `move` as `Promise<void>`; the operation
 * result map spells that `undefined`, and this is the seam that says so.
 */
const settled = async (run: Promise<void>): Promise<undefined> => {
  await run;
};

/**
 * Where a conditional operation's single native call stands while its onion
 * runs — see {@link Files.#dispatchConditional}.
 */
interface ConditionalSettlement {
  state: "idle" | "pending" | "success" | "error";
}

/** How far a move's copy-then-delete fallback got, kept across its retries. */
interface MoveProgress {
  copied: boolean;
  /** Whether a delete was sent. It may have landed without saying so. */
  deleting: boolean;
}

const bindFileUpload = <A extends Adapter>(
  files: Files<A>,
  key: string
): FileHandle["upload"] => {
  function upload(
    body: Body,
    opts: ConditionalUploadOptions
  ): Promise<ConditionalUploadResult>;
  function upload(body: Body, opts?: UploadOptions): Promise<UploadResult>;
  function upload(body: Body, opts?: UploadOptions): Promise<UploadResult> {
    return files.upload(key, body, opts);
  }

  return upload;
};

export class Files<A extends Adapter = Adapter> {
  readonly #adapter: A;
  readonly #defaults: OperationOptions;
  readonly #hooks: FilesHooks | undefined;
  readonly #isReadOnly: boolean;
  readonly #prefix: string;
  /** The normalized `receipts` option — see {@link FilesOptions.receipts}. */
  readonly #receipts: ReceiptsConfig;
  /** The `receipts` option as supplied, carried verbatim into {@link Files.readonly}. */
  readonly #receiptsOption: FilesOptions<A>["receipts"];
  /** The installed plugins, carried into {@link Files.readonly}. */
  readonly #plugins: readonly FilesPlugin[] | undefined;
  /**
   * The `wrap` functions of {@link Files.#plugins}, in order, type-erased for
   * folding. Empty when no plugin wraps — the hot path {@link Files.#dispatch}
   * short-circuits on its length so a plugin-free instance is byte-identical.
   */
  readonly #wraps: InternalWrap[];
  /**
   * Whether any plugin wraps operations or narrows {@link Files.capabilities}
   * — either way the adapter's own declaration no longer tells the whole
   * story, so {@link Files.#dispatch} gates options on the plugin-narrowed
   * snapshot before the onion runs. `false` keeps a plugin-free instance on
   * the inner adapter-declaration checks alone.
   */
  readonly #gatesBeforePlugins: boolean;

  constructor(opts: FilesOptions<A>) {
    const {
      adapter,
      hooks,
      prefix,
      readonly: readOnly,
      plugins,
      receipts,
      ...defaults
    } = opts;

    this.#adapter = adapter;
    this.#hooks = hooks;
    this.#isReadOnly = readOnly === true;
    this.#prefix = normalizePrefix(prefix);
    this.#receiptsOption = receipts;
    this.#receipts = resolveReceiptsConfig(receipts);
    this.#defaults = defaults;
    this.#plugins = plugins?.map(forInstance);
    // A generic `wrap` can't be folded without per-call type parameters, so
    // erase to the internal signature here; the typed boundary is restored in
    // `#dispatch`. Plugin authors never see this; their `(op, next)` stays typed.
    // SAFETY: `InternalWrap` is the plugin's `wrap` with `O` instantiated to
    // the whole `FilesOperation` union and `next` erased the same way; the
    // union result it then returns is exactly what `#dispatch` narrows back.
    this.#wraps = (this.#plugins ?? []).flatMap((plugin) =>
      plugin.wrap ? [plugin.wrap as InternalWrap] : []
    );
    this.#gatesBeforePlugins = (this.#plugins ?? []).some(
      (plugin) => plugin.wrap !== undefined || plugin.capabilities !== undefined
    );

    // `extend` runs against the fully-wrapped instance (fields + `#wraps` are
    // already set), so an extension method that calls back into `this.upload()`
    // goes through the onion too.
    if (this.#plugins) {
      this.#applyExtensions(this.#plugins);
    }
  }

  /**
   * Graft each plugin's `extend` surface onto this instance, failing closed on
   * any collision. A new own property would shadow a real method (`#private`
   * fields are unreachable by `Object.assign`, so methods are the only hazard),
   * so we throw at construction rather than let a plugin silently break
   * `upload` / `download` / etc. — or make the instance thenable via a `then`
   * key, which would corrupt `await files`.
   */
  #applyExtensions(plugins: readonly FilesPlugin[]): void {
    const contributed = new Set<PropertyKey>();

    for (const plugin of plugins) {
      if (!plugin.extend) {
        continue;
      }

      // SAFETY: `Files<A>` differs from `Files` only in the adapter type
      // parameter, which narrows `raw`; `extend` is written against the base
      // `Files` surface, which every instance satisfies.
      const surface = plugin.extend(this as Files);

      // Every own key `Object.assign` will copy — symbols included, since a
      // symbol-keyed member (the internal event-folding method) is shadowed
      // just as easily as a named one.
      for (const key of Reflect.ownKeys(surface)) {
        // A new own property would shadow a real method or getter (every one
        // lives on the prototype, including inherited `Object` members), and a
        // `then` key would make the instance thenable and corrupt `await files`.
        if (key === "then" || key in Files.prototype) {
          throw new FilesError(
            "Invalid",
            `plugin "${plugin.name}": extension "${String(key)}" collides with an existing Files member`
          );
        }

        if (contributed.has(key)) {
          throw new FilesError(
            "Invalid",
            `plugin "${plugin.name}": extension "${String(key)}" collides with another plugin's extension`
          );
        }

        contributed.add(key);
      }

      Object.assign(this, surface);
    }
  }

  /**
   * Run `op` through the plugin onion, then `base` (the real operation).
   * `plugins[0]` is outermost. Short-circuits straight to `base` when nothing
   * wraps, so the no-plugin path costs nothing. Lives **inside** the
   * `#action` / `#writeAction` hooks but **outside** `#run` retry and `#path`
   * prefixing — plugins see caller-facing keys and run once per logical op.
   */
  #dispatch<O extends FilesOperation>(
    op: O,
    base: InternalNext
  ): Promise<OperationResult<O>> {
    // SAFETY (all three restores below): the onion is erased to the union of
    // every verb's result so wraps can be folded; the op handed in is `O`, and
    // each layer must resolve to the result of the op it received (a plugin
    // returning another verb's result is a type error in its own `wrap`), so
    // the erased result is this op's `OperationResult<O>`.
    if (this.#gatesBeforePlugins) {
      // Refuse an unsupported option before any plugin runs, so a plugin
      // can't do I/O (a version snapshot, a trash move) for a call the core
      // is about to reject. The inner gates still catch options a plugin
      // injects on the way in, but they read only the adapter's declaration —
      // so this is also the one place a plugin that narrows a capability
      // without wrapping anything gets that narrowing enforced. A malformed
      // numeric option is refused here for the same reason.
      try {
        assertValidOperationOptions(op);
        this.#assertSupportedBeforePlugins(op);
      } catch (error) {
        return Promise.reject(error);
      }
    }

    if (!isConditionalOperation(op)) {
      if (this.#wraps.length === 0) {
        // SAFETY: see above.
        return base(op) as Promise<OperationResult<O>>;
      }

      // The one guard an ordinary root needs sits innermost: whatever a plugin
      // hands to `next()` ends up here before it can reach the provider, so a
      // predicate introduced anywhere in the onion is rejected exactly once
      // without a per-hop check on the hottest path (every bulk item).
      //
      // Every link is `async`: `next` is typed to return a promise, so a
      // refusal the core raises synchronously (an invalid key, an unsupported
      // option) or a `wrap` that throws before returning must reach the
      // plugin that called `next` as a rejection, where its `.catch()` /
      // `.finally()` can see it.
      const rejectIntroducedConditional: InternalNext = async (nextOp) => {
        if (isConditionalOperation(nextOp)) {
          throw new FilesError(
            "Invalid",
            "a plugin cannot introduce a conditional predicate into an ordinary operation"
          );
        }

        return await base(nextOp);
      };

      // Fold from the innermost wrap outward so `plugins[0]` ends up outermost.
      let chain: InternalNext = rejectIntroducedConditional;

      for (const wrap of this.#wraps.toReversed()) {
        const next = chain;
        chain = async (nextOp) => await wrap(nextOp, next);
      }

      // SAFETY: see above.
      return chain(op) as Promise<OperationResult<O>>;
    }

    // SAFETY: see above.
    return this.#dispatchConditional(op, base) as Promise<OperationResult<O>>;
  }

  /**
   * Conditional operations are allowed through the same onion as ordinary
   * calls, but their native predicate is a non-bypassable capability boundary.
   * Every `next()` must retain it exactly, and a successful chain must settle
   * exactly one invocation of the real operation.
   */
  async #dispatchConditional(
    op: ConditionalFilesOperation,
    base: InternalNext
  ): Promise<AnyOperationResult> {
    const fingerprint = conditionalOperationFingerprint(op);
    // Memoized by operation identity: a plugin that forwards the same object
    // costs one string comparison, one that spreads a copy costs one
    // serialization — either way, one check per `next()`.
    const fingerprints = new WeakMap<object, string>([[op, fingerprint]]);
    const settlement: ConditionalSettlement = { state: "idle" };
    let violation: FilesError | undefined;
    let baseFailure: unknown;
    let postNextFailure: unknown;
    let hasPostNextFailure = false;
    let nativeUploadEtag: string | undefined;

    const rejectViolation = (message: string, cause?: unknown): never => {
      const error = new FilesError("Invalid", message, cause);
      violation ??= error;
      throw error;
    };

    const assertSamePredicate = (candidate: FilesOperation): void => {
      if (!isConditionalOperation(candidate)) {
        return rejectViolation(
          "a plugin cannot remove or change a conditional operation predicate"
        );
      }

      let candidateFingerprint = fingerprints.get(candidate);

      if (candidateFingerprint === undefined) {
        try {
          candidateFingerprint = conditionalOperationFingerprint(candidate);
        } catch (error) {
          return rejectViolation(
            "a plugin produced an invalid conditional operation predicate",
            error
          );
        }

        fingerprints.set(candidate, candidateFingerprint);
      }

      if (candidateFingerprint !== fingerprint) {
        rejectViolation(
          "a plugin cannot remove or change a conditional operation predicate"
        );
      }
    };

    // Once the native call has committed, any rejection that follows — an
    // awaited plugin throwing after `next()`, or a post-commit check failing
    // below — describes an applied-but-unacknowledged mutation. Mark it so
    // hooks, audit, and callers can tell it apart from a veto or a provider
    // failure, and know to reconcile rather than retry the same predicate.
    // Idempotent, so a rejection marked on its way through an inner layer
    // keeps its identity (and its original `cause`) as it bubbles outward.
    // An exact read commits nothing, so a failure after it stays an ordinary
    // failure — though an acknowledgement a plugin raised itself still passes
    // through untouched.
    const applied = (cause: unknown): FilesError =>
      op.kind === "download" || (cause instanceof FilesError && cause.applied)
        ? FilesError.wrap(cause)
        : FilesError.applied(cause, nativeUploadEtag);

    const guardedBase: InternalNext = async (nextOp) => {
      if (settlement.state !== "idle") {
        // The once-only rule is documented, but when the first call failed
        // that failure is the interesting part — carry it as the cause so a
        // retrying plugin's caller can still see why the provider said no.
        rejectViolation(
          settlement.state === "error"
            ? "a plugin cannot invoke a conditional provider operation more than once; the first invocation failed (see cause)"
            : "a plugin cannot invoke a conditional provider operation more than once",
          settlement.state === "error" ? baseFailure : undefined
        );
      }

      settlement.state = "pending";
      let result: AnyOperationResult;

      try {
        result = await base(nextOp);
      } catch (error) {
        settlement.state = "error";
        baseFailure = error;
        throw error;
      }

      // The provider accepted the write, so it has committed whatever the
      // result looks like: a malformed ETag is a post-commit failure, marked
      // applied (with no `appliedEtag`, since there's no usable one).
      settlement.state = "success";

      if (op.kind === "upload") {
        try {
          assertConditionalUploadResult(result);
        } catch (error) {
          throw applied(error);
        }

        nativeUploadEtag = result.etag;
      }

      return result;
    };

    const markCommitted = async (
      pending: Promise<AnyOperationResult>
    ): Promise<AnyOperationResult> => {
      try {
        return await pending;
      } catch (error) {
        throw settlement.state === "success" ? applied(error) : error;
      }
    };

    // Every `next()` a plugin calls passes through exactly one predicate
    // check, on the candidate it hands over; the root itself was validated
    // when it was snapshotted, so the outermost call needs none. A rejection
    // coming back out of `next()` after the commit is marked applied *before*
    // the wrap sees it, so an outer observer (e.g. `audit()`) records the
    // mutation as applied rather than as a plain failure.
    let chain: InternalNext = guardedBase;

    for (const wrap of this.#wraps.toReversed()) {
      const next = chain;
      // eslint-disable-next-line no-loop-func -- each iteration captures its own block-scoped wrap/next pair
      chain = async (nextOp) => {
        try {
          // `async`, so a refused candidate rejects `next()` rather than
          // throwing out of it (see the ordinary chain in `#dispatch`).
          return await wrap(nextOp, async (candidate) => {
            assertSamePredicate(candidate);

            return await markCommitted(next(candidate));
          });
        } catch (error) {
          // An outer plugin may swallow an inner plugin's post-commit throw
          // and hand back something else; remember the first such failure so
          // the caller learns about the applied-but-unacknowledged outcome
          // rather than a synthesized success.
          if (settlement.state === "success" && !hasPostNextFailure) {
            postNextFailure = error;
            hasPostNextFailure = true;
          }

          throw error;
        }
      };
    }

    let result: AnyOperationResult;

    try {
      result = await chain(op);
    } catch (error) {
      throw settlement.state === "success" ? applied(error) : error;
    }

    if (settlement.state !== "success") {
      // A latched violation is only decisive when nothing committed. Every
      // violation is rejected *before* the guarded base runs, so a plugin
      // that caught one and then called `next(op)` correctly has committed
      // exactly one native request with the caller's predicate — reporting
      // that as a failure would hide an applied write behind a misleading
      // message. When no native call landed at all, the first violation is
      // the most useful error to surface.
      if (violation !== undefined) {
        throw FilesError.wrap(violation);
      }

      rejectViolation(
        "a plugin cannot synthesize a successful conditional operation"
      );
    }

    if (hasPostNextFailure) {
      throw applied(postNextFailure);
    }

    if (op.kind === "upload") {
      try {
        assertConditionalUploadResult(result);
      } catch (error) {
        throw applied(error);
      }

      if (result.etag !== nativeUploadEtag) {
        throw applied(
          new FilesError(
            "Invalid",
            "a plugin cannot replace the ETag returned by a conditional upload"
          )
        );
      }
    }

    return result;
  }

  /**
   * The real operation behind a single {@link FilesOperation} — the innermost
   * layer of the onion, and the one place every single-key verb does its
   * `#path` prefixing, capability gating, `#run` retry, and result
   * prefix-stripping. Centralizing it (rather than passing each method's
   * closure) lets a raw `wrap` re-route by calling `next` with a different
   * `kind`. The array forms keep their own per-item closure for the item's own
   * verb (retry-free, no per-item hooks) but fall back here for any verb a
   * plugin re-routes to, so a cross-kind sub-op behaves the same inside a bulk
   * call as in a single one.
   */
  // eslint-disable-next-line complexity -- exhaustive provider dispatch keeps every primitive in one auditable boundary
  #perform(op: FilesOperation): Promise<AnyOperationResult> {
    switch (op.kind) {
      case "upload": {
        return this.#runUpload(
          op.key,
          op.body,
          op.options,
          true,
          {
            ...(op.mode === "create" && { condition: "create" as const }),
            ...(op.mode === "replace" && { condition: "replace" as const }),
            key: op.key,
            type: "upload",
          },
          op.mode === "create" || op.mode === "replace" ? op : undefined
        );
      }

      case "download": {
        const ctx: ActionContext = {
          ...(op.mode === "exact" && { condition: "exact-read" }),
          key: op.key,
          type: "download",
        };

        const path = this.#path(op.key);

        if (op.options?.range) {
          this.#assertRangeSupported(op.options.range);
        }

        if (op.mode === "exact") {
          const exactRead = this.#adapter.conditional?.exactRead;

          if (!exactRead) {
            return this.#unsupportedConditional("exact reads");
          }

          return this.#run(
            op.options,
            async (attemptOpts) =>
              this.#storedFile(
                await exactRead(path, op.etag, attemptOpts),
                op.options?.range
              ),
            true,
            ctx
          );
        }

        return this.#run(
          op.options,
          async (attemptOpts) =>
            this.#storedFile(
              await this.#adapter.download(path, attemptOpts),
              op.options?.range
            ),
          true,
          ctx
        );
      }

      case "head": {
        const ctx: ActionContext = { key: op.key, type: "head" };
        const path = this.#path(op.key);

        return this.#run(
          op.options,
          async (attemptOpts) =>
            this.#fileInfo(await this.#adapter.head(path, attemptOpts)),
          true,
          ctx
        );
      }

      case "exists": {
        const ctx: ActionContext = { key: op.key, type: "exists" };
        const path = this.#path(op.key);

        return this.#run(
          op.options,
          (attemptOpts) => this.#adapter.exists(path, attemptOpts),
          true,
          ctx
        );
      }

      case "delete": {
        const ctx: ActionContext = {
          ...(op.mode === "match" && { condition: "match-delete" }),
          key: op.key,
          type: "delete",
        };

        const path = this.#path(op.key);

        if (op.mode === "match") {
          const conditionalDelete = this.#adapter.conditional?.delete;

          if (!conditionalDelete) {
            return this.#unsupportedConditional("conditional deletes");
          }

          return settled(
            this.#run(
              op.options,
              (attemptOpts) => conditionalDelete(path, op.etag, attemptOpts),
              true,
              ctx
            )
          );
        }

        return settled(
          this.#run(
            op.options,
            (attemptOpts) => this.#adapter.delete(path, attemptOpts),
            true,
            ctx
          )
        );
      }

      case "copy": {
        const ctx: ActionContext = {
          ...(op.mode === "conditional" && {
            condition: "conditional-copy" as const,
          }),
          from: op.from,
          to: op.to,
          type: "copy",
        };

        const fromPath = this.#path(op.from, "copy source");
        const toPath = this.#path(op.to, "copy destination");

        if (op.mode === "conditional") {
          const conditionalCopy = this.#adapter.conditional?.copy;

          const supportsDestination =
            op.destination.type === "create"
              ? conditionalCopy?.destinationCreate === true
              : conditionalCopy?.destinationReplace === true;

          if (
            !isFunction(conditionalCopy?.run) ||
            conditionalCopy.sourceEtag !== true ||
            conditionalCopy.atomicSourceDestination !== true ||
            !supportsDestination
          ) {
            return this.#unsupportedConditional("conditional copies");
          }

          return settled(
            this.#run(
              op.options,
              (attemptOpts) =>
                conditionalCopy.run(
                  fromPath,
                  toPath,
                  { destination: op.destination, source: op.source },
                  attemptOpts
                ),
              true,
              ctx
            )
          );
        }

        return settled(
          this.#run(
            op.options,
            (attemptOpts) => this.#adapter.copy(fromPath, toPath, attemptOpts),
            true,
            ctx
          )
        );
      }

      case "move": {
        const ctx: ActionContext = { from: op.from, to: op.to, type: "move" };
        const fromPath = this.#path(op.from, "move source");
        const toPath = this.#path(op.to, "move destination");
        const progress: MoveProgress = { copied: false, deleting: false };

        return settled(
          this.#run(
            op.options,
            (attemptOpts) =>
              this.#move(fromPath, toPath, progress, attemptOpts),
            true,
            ctx
          )
        );
      }

      case "list": {
        return this.#performList(op.options);
      }

      case "url": {
        const ctx: ActionContext = { key: op.key, type: "url" };
        const path = this.#path(op.key);
        // These checks also catch an option a plugin injected on the way in.
        assertValidOperationOptions(op);
        // The same normalization the capabilities snapshot uses, without
        // building the rest of it. The content type goes first: it's the more
        // specific refusal, and the one the gateway explains.
        const signedUrl = normalizeSignedUrl(this.#declared().signedUrl);

        if (
          op.options?.responseContentType !== undefined &&
          signedUrl.contentType !== true
        ) {
          throw contentTypeUnsupported(
            `${this.#adapter.name}: ${URL_CONTENT_TYPE_UNSUPPORTED} this adapter`
          );
        }

        if (op.options?.expiresIn !== undefined && !signedUrl.supported) {
          throw new FilesError(
            "Unsupported",
            `${this.#adapter.name}: ${EXPIRING_URL_UNSUPPORTED} this adapter`
          );
        }

        return this.#run(
          op.options,
          (attemptOpts) => this.#adapter.url(path, attemptOpts),
          true,
          ctx
        );
      }

      case "signedUploadUrl": {
        const ctx: ActionContext = { key: op.key, type: "signedUploadUrl" };
        const path = this.#path(op.key);
        assertValidOperationOptions(op);
        // Only here, since a plugin may bring a bound in range on the way in:
        // `signedUrlPolicy()` lowers `Infinity` to its cap.
        assertValidSizeBounds(op.options);

        // SAFETY: the public `signedUploadUrl(key, opts)` always supplies
        // options and `#run` hands that same object back (minus
        // `retries`/`timeout`); `op.options` is optional only because every
        // operation's options are, for plugins that construct ops by hand.
        return this.#run(
          op.options,
          (attemptOpts) =>
            this.#adapter.signedUploadUrl(
              path,
              attemptOpts as SignUploadOptions
            ),
          true,
          ctx
        );
      }

      default: {
        return unreachableOperation(op);
      }
    }
  }

  /** The prefix-aware `list` body, extracted so {@link Files.#perform} stays flat. */
  #performList(opts?: ListOptions): Promise<ListResult> {
    const ctx: ActionContext = { type: "list" };
    assertPositiveInteger(opts?.limit, "limit");
    this.#assertDelimiterSupported(opts);

    if (!this.#prefix) {
      return this.#run(
        opts,
        (attemptOpts) => this.#adapter.list(attemptOpts),
        true,
        ctx
      );
    }

    const prefix = opts?.prefix
      ? `${this.#prefix}/${opts.prefix.replace(/^\/+/u, "")}`
      : `${this.#prefix}/`;

    return this.#run(
      opts,
      async (attemptOpts) => {
        const result = await this.#adapter.list({ ...attemptOpts, prefix });

        return {
          ...result,
          items: result.items.map((item) => this.#fileInfo(item)),
          ...(result.prefixes && {
            prefixes: result.prefixes.map((p) => this.#stripPrefix(p)),
          }),
        };
      },
      true,
      ctx
    );
  }

  /**
   * Wrap a public operation so it reports a single `onAction` event when it
   * settles, plus `onError` when it rejects. Short-circuits to the bare call
   * when neither hook is set, so the no-hooks path stays cheap. `onRetry` is
   * emitted separately, from {@link Files.#run}.
   */
  async #action<T>(
    ctx: ActionContext,
    fn: () => Promise<T>,
    sha256Of?: () => Promise<string | undefined>
  ): Promise<T> {
    const hooks = this.#hooks;

    if (!(hooks?.onAction || hooks?.onError)) {
      // Still normalize a plugin's bare throw: callers always get a FilesError,
      // hooks or no hooks.
      try {
        return await fn();
      } catch (error) {
        throw FilesError.wrap(error);
      }
    }

    const startedAt = Date.now();

    try {
      const result = await fn();
      const settledAt = Date.now();
      const durationMs = settledAt - startedAt;

      if (hooks.onAction) {
        // The fingerprint is resolved here — on the success path, and only when
        // an `onAction` is present to receive it — so a missing receipt
        // consumer, or an upload that failed, never reads or hashes the body.
        // `sha256Of` swallows its own read/hash errors: a receipt must never
        // break the operation it observes.
        const sha256 =
          this.#receipts.sha256 && sha256Of ? await sha256Of() : undefined;

        const receipt = this.#makeReceipt(
          ctx,
          result,
          durationMs,
          settledAt,
          sha256
        );

        emitHook(hooks.onAction, {
          ...ctx,
          durationMs,
          result,
          status: "success",
          ...(receipt && { receipt }),
        });
      }

      return result;
    } catch (error) {
      const wrapped = FilesError.wrap(error);
      const durationMs = Date.now() - startedAt;
      emitHook(hooks.onError, { ...ctx, durationMs, error: wrapped });
      emitHook(hooks.onAction, {
        ...ctx,
        durationMs,
        error: wrapped,
        status: "error",
      });
      throw wrapped;
    }
  }

  /**
   * Build the provenance {@link Receipt} for a settled mutating call, or
   * `undefined` when receipts are off or the verb isn't one a receipt describes
   * (reads, `signedUploadUrl`). Every field but `sha256` is derived from what
   * the action already holds — the caller-facing key (`ctx.key` for
   * `upload` / `delete`, `ctx.to` for `copy` / `move`), the adapter name, and
   * `bytes` / `etag` read off a single-`upload` {@link UploadResult}. `sha256`
   * is the only value passed in pre-computed, and only by the upload path.
   */
  #makeReceipt<T>(
    ctx: ActionContext,
    result: T,
    durationMs: number,
    ts: number,
    sha256?: string
  ): Receipt | undefined {
    if (!this.#receipts.enabled) {
      return;
    }

    const op = receiptOpFor(ctx.type);
    // Receipts describe content landing at a key. `copy` / `move` report the
    // destination; everything else reports its own key. The bulk array forms
    // carry `keys` rather than `key` and aggregate many results, so they don't
    // map onto a single per-object receipt — skip them.
    const key = op === "copy" || op === "move" ? ctx.to : ctx.key;

    if (op === undefined || key === undefined) {
      return;
    }

    // A single upload resolves to an `UploadResult`; read `size` / `etag` off
    // it as checked fields, since a plugin may hand back a reshaped result.
    const upload = op === "upload" && isObject(result) ? result : undefined;

    return buildReceipt({
      durationMs,
      key,
      op,
      provider: this.#adapter.name,
      ts,
      ...(ctx.condition !== undefined && { condition: ctx.condition }),
      ...(upload &&
        "size" in upload &&
        isNumber(upload.size) && { bytes: upload.size }),
      ...(upload &&
        "etag" in upload &&
        isString(upload.etag) && { etag: upload.etag }),
      ...(sha256 !== undefined && { sha256 }),
    });
  }

  get raw(): A["raw"] {
    return this.#adapter.raw;
  }

  get adapter(): A {
    return this.#adapter;
  }

  /**
   * The instance's key prefix (normalized — no leading/trailing slashes), or
   * `""` when none was configured. Plugins that build an internal
   * {@link Files} over {@link Files.adapter} (e.g. `extend` methods that
   * address the same store directly) must re-apply it, or their keys won't
   * line up with operations that ran through the instance.
   */
  get prefix(): string {
    return this.#prefix;
  }

  /**
   * `true` on a read-only instance — one built with `readonly: true`, or
   * returned by {@link Files.readonly} — whose write verbs throw `ReadOnly`.
   * Plugins whose `extend` methods write through an internal {@link Files}
   * (which doesn't inherit the flag) check it to refuse those writes the same
   * way.
   */
  get isReadOnly(): boolean {
    return this.#isReadOnly;
  }

  /**
   * The constructor-level `timeout` / `retries` / `signal` defaults, as a
   * fresh copy. Plugins that drive a second adapter through an internal
   * {@link Files} (`failover()` secondaries, the `tiering()` cold tier) spread
   * these into it, so the instance's defaults govern every backend rather
   * than only the primary.
   */
  get defaults(): OperationOptions {
    return { ...this.#defaults };
  }

  /**
   * A queryable snapshot of what the underlying adapter can do — see
   * {@link AdapterCapabilities}. Lets callers branch on capability up front
   * (e.g. skip a `range` request when `rangeRead` is `false`, or fall back to
   * `download()` when `signedUrl.supported` is `false`) instead of discovering
   * the limit by catching a throw at call time.
   *
   * Built live on each read from the adapter's
   * {@link Adapter.capabilities} declaration (conservative values for anything
   * it leaves out), with `resumable` and `conditional` derived from the
   * methods that implement them. Each installed plugin's
   * {@link FilesPlugin.capabilities} hook is then folded over that snapshot in
   * `plugins` order, so a plugin that can't honor a capability end to end (e.g.
   * a body transform and presigned URLs) narrows what is advertised. The
   * wrapper gates options on this same snapshot before any plugin runs.
   */
  get capabilities(): AdapterCapabilities {
    let caps = this.#adapterCapabilities();

    for (const plugin of this.#plugins ?? []) {
      if (plugin.capabilities) {
        caps = plugin.capabilities(caps);
      }
    }

    return caps;
  }

  /** The adapter-derived half of {@link Files.capabilities}, before plugins. */
  #adapterCapabilities(): AdapterCapabilities {
    const a = this.#adapter;
    const declared = this.#declared();
    const conditionalCopy = a.conditional?.copy;

    const nativeConditionalCopy =
      isFunction(conditionalCopy?.run) &&
      conditionalCopy.sourceEtag === true &&
      conditionalCopy.atomicSourceDestination === true;

    return {
      cacheControl: declared.cacheControl === true,
      conditional: {
        copy: {
          atomicSourceDestination: nativeConditionalCopy,
          destinationCreate:
            nativeConditionalCopy && conditionalCopy.destinationCreate === true,
          destinationReplace:
            nativeConditionalCopy &&
            conditionalCopy.destinationReplace === true,
          sourceEtag: nativeConditionalCopy,
        },
        create: isFunction(a.conditional?.create),
        delete: isFunction(a.conditional?.delete),
        exactRead: isFunction(a.conditional?.exactRead),
        multipart: { create: false, replace: false },
        replace: isFunction(a.conditional?.replace),
      },
      delimiter: normalizeDelimiterSupport(declared.delimiter),
      events: declared.events ? { format: declared.events.format } : false,
      metadata: declared.metadata === true,
      publicUrl: declared.publicUrl === true,
      rangeRead: declared.rangeRead === true,
      resumable: isFunction(a.resumableUpload),
      serverSideCopy: declared.serverSideCopy === true,
      // Fresh objects, so a plugin hook can't reach through the snapshot and
      // rewrite the adapter's own declaration.
      signedUpload: normalizeSignedUpload(declared.signedUpload),
      signedUrl: normalizeSignedUrl(declared.signedUrl),
      uploadProgress: declared.uploadProgress === true,
    };
  }

  /** The adapter's own declaration, or an empty one (everything unsupported). */
  #declared(): AdapterCapabilityDeclaration {
    return this.#adapter.capabilities ?? {};
  }

  /**
   * Gate the caller's options against the plugin-narrowed capabilities, ahead
   * of the onion (see {@link Files.#dispatch}). A capability the adapter
   * lacks throws the adapter's usual message; one a plugin turns off names the
   * plugin, since the adapter itself would have honored it.
   */
  #assertSupportedBeforePlugins(op: FilesOperation): void {
    const opts = op.options;

    if (op.kind === "upload") {
      const uploadOpts: UploadOptions | undefined = opts;

      if (uploadOpts?.metadata && Object.keys(uploadOpts.metadata).length > 0) {
        this.#assertCapability(
          (caps) => caps.metadata,
          "`metadata` is not supported by"
        );
      }

      if (uploadOpts?.cacheControl) {
        this.#assertCapability(
          (caps) => caps.cacheControl,
          "`cacheControl` is not supported by"
        );
      }

      if (uploadOpts?.control !== undefined) {
        this.#assertCapability(
          (caps) => caps.resumable,
          "pause-able/resumable uploads are not supported by"
        );
      }

      return;
    }

    if (op.kind === "download" && op.options?.range) {
      this.#assertCapability(
        (caps) => caps.rangeRead,
        "range downloads are not supported by"
      );

      return;
    }

    if (op.kind === "url") {
      this.#assertUrlSupported(op.options);

      return;
    }

    if (op.kind === "list") {
      const delimiter = op.options?.delimiter;

      if (isString(delimiter) && delimiter !== "") {
        this.#assertCapability(
          (caps) => caps.delimiter !== false,
          "directory-style listing (delimiter) is not supported by"
        );
        this.#assertCapability(
          (caps) => delimiterAllowed(caps.delimiter, delimiter),
          'only the "/" delimiter is supported by'
        );
      }
    }
  }

  #assertUrlSupported(opts: UrlOptions | undefined): void {
    // The content type goes first: it's the more specific refusal, and the
    // one the gateway explains.
    const checks: CapabilityCheck[] = [];

    if (opts?.responseContentType !== undefined) {
      checks.push({
        // A hook that turns signing off but spreads the rest of `signedUrl`
        // keeps `contentType: true`; signing is what binds the override.
        allows: (caps) =>
          caps.signedUrl.supported && caps.signedUrl.contentType === true,
        refuse: contentTypeUnsupported,
        unsupported: URL_CONTENT_TYPE_UNSUPPORTED,
      });
    }

    if (opts?.expiresIn !== undefined) {
      checks.push({
        allows: (caps) => caps.signedUrl.supported,
        unsupported: EXPIRING_URL_UNSUPPORTED,
      });
    }

    this.#assertCapabilities(checks);
  }

  #assertCapability(
    allows: (caps: AdapterCapabilities) => boolean,
    unsupported: string
  ): void {
    this.#assertCapabilities([{ allows, unsupported }]);
  }

  /**
   * Refuse with the first failing check, folding the plugins' capability
   * hooks once for all of them: against the adapter's own snapshot, then
   * after each plugin, so a capability a plugin turns off names that plugin.
   */
  #assertCapabilities(checks: readonly CapabilityCheck[]): void {
    if (checks.length === 0) {
      return;
    }

    const refuseUnless = (
      caps: AdapterCapabilities,
      describe: (unsupported: string) => string
    ): void => {
      const failed = checks.find((check) => !check.allows(caps));

      if (failed) {
        const message = describe(failed.unsupported);
        throw failed.refuse
          ? failed.refuse(message)
          : new FilesError("Unsupported", message);
      }
    };

    let caps = this.#adapterCapabilities();
    refuseUnless(
      caps,
      (unsupported) => `${this.#adapter.name}: ${unsupported} this adapter`
    );

    for (const plugin of this.#plugins ?? []) {
      if (plugin.capabilities) {
        caps = plugin.capabilities(caps);
        refuseUnless(
          caps,
          (unsupported) => `${unsupported} the "${plugin.name}" plugin`
        );
      }
    }
  }

  readonly(): Files<A> {
    return new Files({
      ...this.#defaults,
      adapter: this.#adapter,
      hooks: this.#hooks,
      prefix: this.#prefix || undefined,
      readonly: true,
      ...(this.#receiptsOption !== undefined && {
        receipts: this.#receiptsOption,
      }),
      // Carry plugins so the read-only clone keeps the same onion and surface;
      // `extend` re-runs in the clone's constructor.
      ...(this.#plugins && { plugins: this.#plugins }),
    });
  }

  file(key: string): FileHandle {
    assertValidKey(key);

    return {
      copyFrom: (sourceKey, opts) => this.copy(sourceKey, key, opts),
      copyTo: (destinationKey, opts) => this.copy(key, destinationKey, opts),
      delete: (opts) => this.delete(key, opts),
      download: (opts) => this.download(key, opts),
      exists: (opts) => this.exists(key, opts),
      head: (opts) => this.head(key, opts),
      key,
      moveFrom: (sourceKey, opts) => this.move(sourceKey, key, opts),
      moveTo: (destinationKey, opts) => this.move(key, destinationKey, opts),
      signedUploadUrl: (opts) => this.signedUploadUrl(key, opts),
      upload: bindFileUpload(this, key),
      url: (opts) => this.url(key, opts),
    };
  }

  #writeAction<T>(
    ctx: ActionContext & { type: WriteActionType },
    fn: () => Promise<T>,
    sha256Of?: () => Promise<string | undefined>
  ): Promise<T> {
    return this.#action(
      ctx,
      () => {
        this.#assertWritable(ctx.type);

        return fn();
      },
      sha256Of
    );
  }

  /**
   * Upload one object or many.
   *
   * - `upload(key, body, opts)` stores a single object and resolves to its
   *   {@link UploadResult}. A failure **throws** a {@link FilesError}.
   * - `upload(items)` stores many in one call — each item carries its own
   *   `key`, `body`, and optional `contentType` / `cacheControl` / `metadata`
   *   — and resolves to an {@link UploadManyResult}. It does **not** throw on
   *   partial failure: successes land in `results`, per-item failures
   *   (including invalid keys) in `errors`, both in the order supplied. The
   *   SDK fans out with bounded `concurrency` (default 8); `stopOnError`
   *   short-circuits at the first failure.
   *
   * Both forms honor the client's `prefix`; the array form reports the keys
   * the caller passed, not the internal prefixed paths.
   */
  upload(
    key: string,
    body: Body,
    opts: ConditionalUploadOptions
  ): Promise<ConditionalUploadResult>;
  upload(key: string, body: Body, opts?: UploadOptions): Promise<UploadResult>;
  upload(
    items: UploadManyItem[],
    opts?: UploadManyOptions
  ): Promise<UploadManyResult>;
  upload(
    keyOrItems: string | UploadManyItem[],
    bodyOrOpts?: Body | UploadManyOptions,
    opts?: UploadOptions
  ): Promise<UploadResult | UploadManyResult> {
    if (Array.isArray(keyOrItems)) {
      const items = keyOrItems;
      // SAFETY: the overloads pair an item array with `UploadManyOptions`;
      // the implementation signature's union is TS overload erasure, not a
      // runtime possibility.
      const bulkOpts = bodyOrOpts as UploadManyOptions | undefined;

      return this.#writeAction(
        { keys: items.map((item) => item.key), type: "upload" },
        () => {
          assertNoBulkCondition("bulk upload", [bulkOpts, ...items]);

          return this.#uploadMany(items, bulkOpts);
        }
      );
    }

    // SAFETY: the overloads pair a single key with a `Body` (see above).
    const body = bodyOrOpts as Body;

    const ctx: ActionContext & { type: "upload" } = {
      key: keyOrItems,
      type: "upload",
    };

    // The body is handed to the adapter untouched. Any `sha256` is taken from it
    // lazily on the success path (see `#action`), so an upload with no receipt
    // consumer — or one that fails — never reads or hashes the body.
    return this.#writeAction(
      ctx,
      () => {
        const condition = snapshotUploadCondition(opts?.condition);

        if (!condition) {
          return this.#dispatch(
            { body, key: keyOrItems, kind: "upload", options: opts },
            (op) => this.#perform(op)
          );
        }

        ctx.condition = condition.type;
        assertConditionalUploadOptions(opts);
        const options = toAdapterUploadOptions(opts);

        return condition.type === "create"
          ? this.#dispatch(
              {
                body,
                key: keyOrItems,
                kind: "upload",
                mode: "create",
                options,
              },
              (op) => this.#perform(op)
            )
          : this.#dispatch(
              {
                body,
                etag: condition.etag,
                key: keyOrItems,
                kind: "upload",
                mode: "replace",
                options,
              },
              (op) => this.#perform(op)
            );
      },
      () => uploadSha256(body)
    );
  }

  /**
   * Run a single upload, threading {@link UploadOptions.onProgress} through.
   *
   * When the adapter reports progress itself
   * ({@link AdapterCapabilityDeclaration.uploadProgress}) the callback is passed straight to
   * it. Otherwise the wrapper reports generically: a `ReadableStream` body is
   * wrapped so bytes are counted as the adapter drains it; a buffered body
   * brackets the call with a `0` and a final event.
   *
   * `retryable` is the caller's retry budget: single-key uploads retry a
   * buffered body per the client's `retries`; the bulk path passes `false` so
   * `upload([...])` is retry-free like every other bulk verb. A stream body
   * never retries regardless — it can't be re-read.
   */
  #runUpload(
    key: string,
    body: Body,
    opts: UploadOptions | undefined,
    retryable: boolean,
    ctx?: ActionContext,
    conditional?: Extract<ConditionalFilesOperation, { kind: "upload" }>
  ): Promise<UploadResult> {
    // Every upload path reads `multipart` from here: the adapter's own
    // multipart upload, the resumable orchestrator, and the bulk form.
    assertValidMultipartOptions(opts?.multipart);
    this.#assertUploadOptionsSupported(opts);
    const path = this.#path(key);

    if (
      conditional &&
      (opts?.control !== undefined || isMultipartRequested(opts?.multipart))
    ) {
      throw new FilesError(
        "Invalid",
        "conditional uploads do not support multipart or resumable controls"
      );
    }

    const nativeConditionalUpload = (() => {
      if (!conditional) {
        return;
      }

      if (conditional.mode === "create") {
        return this.#adapter.conditional?.create;
      }

      const replace = this.#adapter.conditional?.replace;

      if (!replace) {
        return;
      }

      return (
        uploadPath: string,
        uploadBody: Body,
        uploadOptions?: AdapterUploadOptions
      ): Promise<ConditionalUploadResult> =>
        replace(uploadPath, uploadBody, conditional.etag, uploadOptions);
    })();

    if (conditional && !nativeConditionalUpload) {
      return this.#unsupportedConditional(
        conditional.mode === "create"
          ? "conditional creates"
          : "conditional replaces"
      );
    }

    if (opts?.control) {
      return this.#runResumable(path, body, opts, opts.control);
    }

    const isStream = body instanceof ReadableStream;
    const canRetryBody = retryable && !isStream;
    const onProgress = opts?.onProgress;

    const upload = async (
      uploadBody: Body,
      attemptOpts: UploadOptions | undefined
    ): Promise<UploadResult> => {
      if (!nativeConditionalUpload) {
        return this.#uploadResult(
          await this.#adapter.upload(path, uploadBody, attemptOpts)
        );
      }

      // The result's ETag is checked by the conditional dispatcher once this
      // returns: the write has committed by then, so a failed check must be
      // reported as applied rather than as a plain provider failure.
      return this.#uploadResult(
        await nativeConditionalUpload(
          path,
          uploadBody,
          toAdapterUploadOptions(attemptOpts)
        )
      );
    };

    if (!onProgress) {
      return this.#run(
        opts,
        (attemptOpts) => upload(body, attemptOpts),
        canRetryBody,
        ctx
      );
    }

    if (this.#declared().uploadProgress === true) {
      // The adapter reports progress itself, from inside its upload — so a
      // throwing reporter would reject the attempt, and `#run` would retry it
      // as a provider error, re-uploading the body. Hand it a guarded
      // callback instead: progress stays fire-and-forget on every path.
      return this.#run(
        {
          ...opts,
          onProgress: (progress: UploadProgress) =>
            emitHook(onProgress, progress),
        },
        (attemptOpts) => upload(body, attemptOpts),
        canRetryBody,
        ctx
      );
    }

    // Generic progress: the adapter does not report it, so the wrapper does.
    // Strip `onProgress` from the options the adapter sees — it would ignore
    // it anyway, and dropping it keeps `total` ownership here.
    // oxlint-disable-next-line sonarjs/no-unused-vars -- destructure-omit drops onProgress from the options the adapter sees
    const { onProgress: _onProgress, ...rest } = opts ?? {};
    const total = byteLengthOf(body);

    if (isStream) {
      const tracked = countingStream(body, (loaded) =>
        // `onProgress` is fire-and-forget: route it through `emitHook` so a
        // throwing reporter can't error the stream and fail the upload.
        emitHook(
          onProgress,
          total === undefined ? { loaded } : { loaded, total }
        )
      );

      return this.#run(
        rest,
        async (attemptOpts) => {
          try {
            return await upload(tracked, attemptOpts);
          } catch (error) {
            // Release the caller's source: an adapter that failed before (or
            // without) draining the wrapper would otherwise leave `body`
            // locked, so the caller could never cancel it. Best-effort — the
            // adapter may still hold the wrapper's reader, and the upload
            // error is the one that matters.
            try {
              await tracked.cancel(error);
            } catch {
              // Locked by the adapter, or already errored: nothing to release.
            }

            throw error;
          }
        },
        false,
        ctx
      );
    }

    // `emitHook` swallows a throw from `onProgress` — a buffered upload's final
    // report runs inside the retryable attempt below, so an unguarded throw
    // there would be caught by `#run` and wrongly retried as a provider error,
    // re-uploading the body. See the fire-and-forget contract on `FilesHooks`.
    emitHook(
      onProgress,
      total === undefined ? { loaded: 0 } : { loaded: 0, total }
    );

    return this.#run(
      rest,
      async (attemptOpts) => {
        const result = await upload(body, attemptOpts);
        const done = total ?? result.size;
        emitHook(onProgress, { loaded: done, total: done });

        return result;
      },
      retryable,
      ctx
    );
  }

  /**
   * Drive a pause-able / resumable upload via {@link UploadOptions.control}.
   * Gates on the adapter's optional {@link Adapter.resumableUpload} capability
   * (mirroring {@link Files.#assertRangeSupported}) and on a re-readable body,
   * then hands off to the orchestrator. Bypasses {@link Files.#run} — the
   * orchestrator owns retry, timeout, and abort for each provider call (the
   * session calls and every chunk), so retrying the whole call would restart
   * the upload from zero.
   */
  async #runResumable(
    path: string,
    body: Body,
    opts: UploadOptions,
    control: UploadControl
  ): Promise<UploadResult> {
    if (!this.#adapter.resumableUpload) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: pause-able/resumable uploads are not supported by this adapter`
      );
    }

    const driver = this.#adapter.resumableUpload(path, {
      ...(opts.multipart !== undefined && { multipart: opts.multipart }),
      ...(opts.cacheControl && { cacheControl: opts.cacheControl }),
      ...(opts.metadata && { metadata: opts.metadata }),
    });

    const signals = [this.#defaults.signal, opts.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined
    );

    const timeout = opts.timeout ?? this.#defaults.timeout;

    const result = await runResumableUpload({
      body,
      control,
      driver,
      signals,
      ...(opts.contentType && { contentTypeHint: opts.contentType }),
      ...(opts.multipart !== undefined && { multipart: opts.multipart }),
      ...(opts.onProgress && { onProgress: opts.onProgress }),
      retries: opts.retries ?? this.#defaults.retries,
      ...(timeout !== undefined && { timeout }),
    });

    return this.#uploadResult(result);
  }

  async #uploadMany(
    items: UploadManyItem[],
    opts?: UploadManyOptions
  ): Promise<UploadManyResult> {
    const onProgress = opts?.onProgress;

    const { errors, results } = await mapMany(
      items,
      (item) => item.key,
      (item) => {
        const itemOpts: UploadOptions = {
          cacheControl: item.cacheControl,
          contentType: item.contentType,
          metadata: item.metadata,
          ...(item.multipart !== undefined && { multipart: item.multipart }),
          ...(onProgress && {
            onProgress: (progress: UploadProgress) =>
              onProgress({ ...progress, key: item.key }),
          }),
        };

        // Route each item through the onion (so a transform/veto sees bulk
        // uploads too). The item's own upload uses #runUpload as the base
        // with `retryable: false` and no `ctx`, so bulk items are retry-free
        // and never fire `onRetry`, like every other bulk verb.
        return this.#dispatch(
          {
            body: item.body,
            bulk: true,
            key: item.key,
            kind: "upload",
            options: itemOpts,
          },
          (op) => {
            // A plugin may re-route to a different verb (e.g. an `exists`
            // probe); those sub-ops take the full single-op path. Only the
            // item's own `upload` stays on the retry-free, hook-quiet base.
            if (op.kind !== "upload") {
              return this.#perform(op);
            }

            return this.#runUpload(op.key, op.body, op.options, false);
          }
        );
      },
      opts
    );

    return errors.length === 0 ? { results } : { errors, results };
  }

  /**
   * Download one object or many.
   *
   * - `download(key, opts)` resolves to a single {@link StoredFile}; a missing
   *   key (or any failure) **throws** a {@link FilesError}.
   * - `download(keys, opts)` resolves to a {@link DownloadManyResult} and does
   *   **not** throw on partial failure: successes land in `results`,
   *   per-key failures (a missing key included) in `errors`, both in input
   *   order. `as` applies to every download; the SDK fans out with bounded
   *   `concurrency` (default 8) and `stopOnError` stops at the first failure.
   *
   * Both forms honor the client's `prefix` and report the caller's keys.
   */
  download(key: string, opts?: DownloadOptions): Promise<StoredFile>;
  download(
    keys: string[],
    opts?: DownloadManyOptions
  ): Promise<DownloadManyResult>;
  download(
    keyOrKeys: string | string[],
    opts?: DownloadOptions | DownloadManyOptions
  ): Promise<StoredFile | DownloadManyResult> {
    if (Array.isArray(keyOrKeys)) {
      const keys = keyOrKeys;

      return this.#action({ keys, type: "download" }, () => {
        assertNoBulkCondition("bulk download", [opts]);

        // SAFETY: the overloads pair a key array with `DownloadManyOptions`;
        // the implementation signature's union is TS overload erasure.
        return this.#downloadMany(
          keys,
          opts as DownloadManyOptions | undefined
        );
      });
    }

    // SAFETY: the overloads pair a single key with `DownloadOptions` (see above).
    const downloadOptions = opts as DownloadOptions | undefined;

    const ctx: ActionContext = {
      key: keyOrKeys,
      type: "download",
    };

    return this.#action(ctx, () => {
      const condition = snapshotEtagCondition(
        downloadOptions?.condition,
        "download"
      );

      if (condition) {
        ctx.condition = "exact-read";
      }

      return this.#dispatch(
        condition
          ? {
              etag: condition.etag,
              key: keyOrKeys,
              kind: "download",
              mode: "exact",
              options: toAdapterDownloadOptions(downloadOptions),
            }
          : {
              key: keyOrKeys,
              kind: "download",
              options: toAdapterDownloadOptions(downloadOptions),
            },
        (op) => this.#perform(op)
      );
    });
  }

  /**
   * Validate a requested byte range and confirm the adapter can serve it.
   * Runs inside the `#action` wrapper so a bad range or an unsupported adapter
   * surfaces through `onError` like any other download failure, and short of a
   * real byte-range primitive we throw rather than quietly fetch-and-slice the
   * whole object (which would forfeit the bandwidth saving callers reach for
   * range to get).
   */
  #assertRangeSupported(range: ByteRange): void {
    const { start, end } = range;

    if (!Number.isInteger(start) || start < 0) {
      throw new FilesError(
        "Invalid",
        "range.start must be a non-negative integer"
      );
    }

    if (end !== undefined && (!Number.isInteger(end) || end < start)) {
      throw new FilesError(
        "Invalid",
        "range.end must be an integer greater than or equal to range.start"
      );
    }

    if (this.#declared().rangeRead !== true) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: range downloads are not supported by this adapter`
      );
    }
  }

  /**
   * Reject upload options the adapter can't honor, before any provider call —
   * the metadata/cacheControl analogue of {@link Files.#assertRangeSupported}.
   * An adapter advertises support via its declared
   * {@link AdapterCapabilityDeclaration.metadata} /
   * {@link AdapterCapabilityDeclaration.cacheControl}; without it, passing the option throws
   * rather than silently dropping the caller's metadata. An empty `metadata`
   * object is treated as "none" so callers can pass `{}` unconditionally. Runs
   * for both the single and bulk upload paths and ahead of the resumable
   * branch, so it is the one place every adapter is gated.
   */
  #assertUploadOptionsSupported(opts?: UploadOptions): void {
    if (
      opts?.metadata &&
      Object.keys(opts.metadata).length > 0 &&
      this.#declared().metadata !== true
    ) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: \`metadata\` is not supported by this adapter`
      );
    }

    if (opts?.cacheControl && this.#declared().cacheControl !== true) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: \`cacheControl\` is not supported by this adapter`
      );
    }
  }

  async #downloadMany(
    keys: string[],
    opts?: DownloadManyOptions
  ): Promise<DownloadManyResult> {
    const as = opts?.as;

    const { errors, results } = await mapMany(
      keys,
      (key) => key,
      (key) =>
        // Per-item onion with the existing adapter call as the base — no #run,
        // so bulk reads stay retry-free, as documented.
        this.#dispatch(
          {
            bulk: true,
            key,
            kind: "download",
            options: as ? { as } : undefined,
          },
          async (op) => {
            // A plugin re-routing to another verb takes the full single-op
            // path; only the item's own `download` stays on this base —
            // retry-free, but still under the constructor `signal`/`timeout`
            // via the non-retryable #run.
            if (op.kind !== "download") {
              return this.#perform(op);
            }

            // The bulk options carry no `range`, but a plugin can inject one;
            // gate it exactly as the single-key path does.
            if (op.options?.range) {
              this.#assertRangeSupported(op.options.range);
            }

            return this.#storedFile(
              await this.#run(
                op.options,
                (o) => this.#adapter.download(this.#path(op.key), o),
                false
              ),
              op.options?.range
            );
          }
        ),
      opts
    );

    return errors.length === 0 ? { results } : { errors, results };
  }

  /**
   * Fetch metadata only — does not transfer the body. Pass one key for a
   * single {@link FileInfo} (throws on failure), or an array for a
   * {@link HeadManyResult} (`results` + per-key `errors`, never throws on
   * partial failure; honors `concurrency` / `stopOnError`). To read the bytes,
   * call {@link Files.download}.
   */
  head(key: string, opts?: OperationOptions): Promise<FileInfo>;
  head(keys: string[], opts?: BulkOptions): Promise<HeadManyResult>;
  head(
    keyOrKeys: string | string[],
    opts?: OperationOptions | BulkOptions
  ): Promise<FileInfo | HeadManyResult> {
    if (Array.isArray(keyOrKeys)) {
      const keys = keyOrKeys;
      // SAFETY: the overloads pair a key array with `BulkOptions`; the
      // implementation signature's union is TS overload erasure.
      const bulkOpts = opts as BulkOptions | undefined;

      return this.#action({ keys, type: "head" }, () =>
        this.#headMany(keys, bulkOpts)
      );
    }

    const ctx: ActionContext = { key: keyOrKeys, type: "head" };
    // SAFETY: the overloads pair a single key with `OperationOptions` (see above).
    const options = opts as OperationOptions | undefined;

    return this.#action(ctx, () =>
      this.#dispatch({ key: keyOrKeys, kind: "head", options }, (op) =>
        this.#perform(op)
      )
    );
  }

  async #headMany(keys: string[], opts?: BulkOptions): Promise<HeadManyResult> {
    const { errors, results } = await mapMany(
      keys,
      (key) => key,
      (key) =>
        this.#dispatch(
          // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined = no per-op options; null would change the dispatch op shape
          { bulk: true, key, kind: "head", options: undefined },
          async (op) => {
            // A plugin re-routing to another verb takes the full single-op
            // path; only the item's own `head` stays on this base —
            // retry-free, but still under the constructor `signal`/`timeout`
            // via the non-retryable #run.
            if (op.kind !== "head") {
              return this.#perform(op);
            }

            return this.#fileInfo(
              await this.#run(
                op.options,
                (o) => this.#adapter.head(this.#path(op.key), o),
                false
              )
            );
          }
        ),
      opts
    );

    return errors.length === 0 ? { results } : { errors, results };
  }

  /**
   * Check whether one key or many exist, without fetching bodies.
   *
   * - `exists(key)` resolves to `true` when the object exists and `false` when
   *   the adapter reports `NotFound`. Other failures still propagate so
   *   callers do not treat auth or transport errors as "missing file".
   * - `exists(keys)` resolves to an {@link ExistsManyResult}: keys split into
   *   `existing` / `missing` (both in input order), with hard errors (auth,
   *   transport) collected in `errors` rather than thrown. The SDK fans out
   *   with bounded `concurrency` (default 8); `stopOnError` stops at the first
   *   hard error.
   */
  exists(key: string, opts?: OperationOptions): Promise<boolean>;
  exists(keys: string[], opts?: BulkOptions): Promise<ExistsManyResult>;
  exists(
    keyOrKeys: string | string[],
    opts?: OperationOptions | BulkOptions
  ): Promise<boolean | ExistsManyResult> {
    if (Array.isArray(keyOrKeys)) {
      const keys = keyOrKeys;
      // SAFETY: the overloads pair a key array with `BulkOptions`; the
      // implementation signature's union is TS overload erasure.
      const bulkOpts = opts as BulkOptions | undefined;

      return this.#action({ keys, type: "exists" }, () =>
        this.#existsMany(keys, bulkOpts)
      );
    }

    const ctx: ActionContext = { key: keyOrKeys, type: "exists" };
    // SAFETY: the overloads pair a single key with `OperationOptions` (see above).
    const options = opts as OperationOptions | undefined;

    return this.#action(ctx, () =>
      this.#dispatch({ key: keyOrKeys, kind: "exists", options }, (op) =>
        this.#perform(op)
      )
    );
  }

  async #existsMany(
    keys: string[],
    opts?: BulkOptions
  ): Promise<ExistsManyResult> {
    const { errors, results } = await mapMany(
      keys,
      (key) => key,
      async (key) => ({
        exists: await this.#dispatch(
          // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined = no per-op options; null would change the dispatch op shape
          { bulk: true, key, kind: "exists", options: undefined },
          (op) => {
            // A plugin re-routing to another verb takes the full single-op
            // path; only the item's own `exists` stays on this base —
            // retry-free, but still under the constructor `signal`/`timeout`
            // via the non-retryable #run.
            if (op.kind !== "exists") {
              return this.#perform(op);
            }

            return this.#run(
              op.options,
              (o) => this.#adapter.exists(this.#path(op.key), o),
              false
            );
          }
        ),
        key,
      }),
      opts
    );

    const existing: string[] = [];
    const missing: string[] = [];

    for (const result of results) {
      (result.exists ? existing : missing).push(result.key);
    }

    return errors.length === 0
      ? { existing, missing }
      : { errors, existing, missing };
  }

  /**
   * Remove one key or many.
   *
   * - `delete(key)` removes a single object and resolves to `void`. A failure
   *   (including a missing key on providers that don't treat delete as
   *   idempotent) **throws** a {@link FilesError}.
   * - `delete(keys)` removes many in one call and resolves to a
   *   {@link DeleteManyResult}. It does **not** throw on partial failure —
   *   per-key failures (and invalid keys) are collected in `errors`, deleted
   *   keys in `results`, both in the order supplied. The adapter's native
   *   bulk primitive is used when available, otherwise the SDK fans out to
   *   single deletes with bounded `concurrency`. With `stopOnError`, keys are
   *   deleted one at a time (skipping the native batch, which can't stop
   *   partway) and the first failure returns the keys deleted so far plus
   *   that error.
   *
   * Both forms honor the client's `prefix`; the array form reports the keys
   * the caller passed, not the internal prefixed paths.
   */
  delete(key: string, opts?: DeleteOptions): Promise<void>;
  delete(keys: string[], opts?: DeleteManyOptions): Promise<DeleteManyResult>;
  delete(
    key: string | string[],
    opts?: DeleteOptions | DeleteManyOptions
  ): Promise<void | DeleteManyResult> {
    if (Array.isArray(key)) {
      const keys = key;

      return this.#writeAction({ keys, type: "delete" }, () => {
        assertNoBulkCondition("bulk delete", [opts]);

        // SAFETY: the overloads pair a key array with `DeleteManyOptions`;
        // the implementation signature's union is TS overload erasure.
        return this.#deleteMany(keys, opts as DeleteManyOptions | undefined);
      });
    }

    // SAFETY: the overloads pair a single key with `DeleteOptions` (see above).
    const deleteOptions = opts as DeleteOptions | undefined;

    const ctx: ActionContext & { type: "delete" } = {
      key,
      type: "delete",
    };

    return this.#writeAction(ctx, () => {
      const condition = snapshotEtagCondition(
        deleteOptions?.condition,
        "delete"
      );

      if (condition) {
        ctx.condition = "match-delete";
      }

      return this.#dispatch(
        condition
          ? {
              etag: condition.etag,
              key,
              kind: "delete",
              mode: "match",
              options: toOperationOptions(deleteOptions),
            }
          : {
              key,
              kind: "delete",
              options: toOperationOptions(deleteOptions),
            },
        (op) => this.#perform(op)
      );
    });
  }

  async #deleteMany(
    keys: string[],
    opts?: DeleteManyOptions
  ): Promise<DeleteManyResult> {
    // With a wrapping plugin installed, the native batch primitive would delete
    // many keys in one call no plugin could intercept, so fan out per key
    // through the onion instead — at the cost of the batch round-trip.
    // `deleteManyWithFallback` gives the same input-order errors, `stopOnError`,
    // and bounded `concurrency`; an invalid key throws in `#path` inside the
    // per-key call and is collected like any other failure.
    //
    // `stopOnError` takes this path without plugins too: a native batch can't
    // stop partway, and validating every key up front would stop on an invalid
    // key *before* deleting the valid keys ahead of it. Per key, in order, the
    // run deletes up to the first failure — whatever kind it is — and so
    // returns the same result with or without plugins.
    if (this.#wraps.length > 0 || opts?.stopOnError) {
      return deleteManyWithFallback(
        keys,
        (key) =>
          this.#dispatch(
            // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined = no per-op options; null would change the dispatch op shape
            { bulk: true, key, kind: "delete", options: undefined },
            (op) => {
              // A plugin re-routing to another verb (e.g. a snapshot `head` +
              // `copy`) takes the full single-op path; only the item's own
              // `delete` stays on this base — retry-free, but still under
              // the constructor `signal`/`timeout` via the non-retryable
              // #run.
              if (op.kind !== "delete") {
                return this.#perform(op);
              }

              return settled(
                this.#run(
                  op.options,
                  (o) => this.#adapter.delete(this.#path(op.key), o),
                  false
                )
              );
            }
          ),
        opts
      );
    }

    // Track each error's position in the caller's array so the final
    // `errors` list stays in input order, even when invalid keys (caught
    // here) interleave with provider failures (reported by the adapter).
    const errors: (BulkError & { index: number })[] = [];
    // Adapters operate on prefixed paths; map each back so the result
    // reflects the keys the caller passed, not the internal path.
    const paths: string[] = [];
    const keyByPath = new Map<string, string>();
    const indexByPath = new Map<string, number>();

    for (const [index, key] of keys.entries()) {
      let path: string;

      try {
        path = this.#path(key);
      } catch (error) {
        errors.push({ error: FilesError.wrap(error), index, key: String(key) });
        continue;
      }

      paths.push(path);

      if (!keyByPath.has(path)) {
        keyByPath.set(path, key);
        indexByPath.set(path, index);
      }
    }

    const toKey = (path: string): string => keyByPath.get(path) ?? path;

    // Retry-free (as documented for bulk), but still under the constructor
    // `signal`/`timeout` via the non-retryable #run: the native bulk
    // primitive runs one per slice of keys (see #nativeDeleteMany), the
    // fan-out fallback one per key. (`stopOnError` never gets here — it took
    // the per-key path above.)
    const nativeDeleteMany = this.#adapter.deleteMany?.bind(this.#adapter);

    const result = nativeDeleteMany
      ? await this.#nativeDeleteMany(nativeDeleteMany, paths, opts)
      : await deleteManyWithFallback(
          paths,
          (path) =>
            this.#run(undefined, (o) => this.#adapter.delete(path, o), false),
          opts
        );

    const deleted = result.results.map(toKey);

    for (const entry of result.errors ?? []) {
      errors.push({
        error: entry.error,
        index: indexByPath.get(entry.key) ?? Number.MAX_SAFE_INTEGER,
        key: toKey(entry.key),
      });
    }

    if (errors.length === 0) {
      return { results: deleted };
    }

    errors.sort((a, b) => a.index - b.index);

    return {
      errors: errors.map(({ error, key }) => ({ error, key })),
      results: deleted,
    };
  }

  /**
   * Run the adapter's native bulk delete under the constructor `signal` /
   * `timeout`. With either set, the paths go out in slices of
   * {@link NATIVE_DELETE_SLICE}, each under its own #run, so the timeout
   * bounds each slice rather than the whole delete. Each slice gets its
   * attempt's signal, so the adapter stops between requests once it aborts.
   *
   * - A slice the signal or timeout cuts off ends the delete: a request it
   *   had in flight may still be running, so sending the next one would
   *   overlap it. Its keys and those of the slices never sent are reported
   *   with the abort error, and the keys earlier slices deleted stay in
   *   `results`.
   *   This holds for the first slice too, as it does for every item a fan-out
   *   delete's signal cuts off, so the abort contract doesn't change with the
   *   adapter or with whether a plugin forces the fan-out.
   * - A slice that fails outright (the adapter threw rather than reporting
   *   per-key errors) has settled, so only its own keys are reported and the
   *   next slice goes out, as the adapters' own batches do. On the first
   *   slice the call rejects instead, as the unsliced call does, since nothing
   *   has been deleted yet.
   *
   * Without either, nothing can cut the delete short, so it's one native call.
   */
  async #nativeDeleteMany(
    deleteMany: NonNullable<Adapter["deleteMany"]>,
    paths: string[],
    opts: DeleteManyOptions | undefined
  ): Promise<DeleteManyResult> {
    const bounded =
      this.#defaults.signal !== undefined ||
      timeoutMs(this.#defaults.timeout) !== undefined;

    // Bulk calls take no per-call signal, so one that rides in on the
    // caller's options anyway (untyped, or through a wider type) is dropped:
    // only a slice's own attempt signal reaches the adapter.
    const bulkOpts = opts && { ...opts, signal: undefined };

    if (!bounded) {
      return await this.#run(
        undefined,
        () => deleteMany(paths, bulkOpts),
        false
      );
    }

    const results: string[] = [];
    const errors: BulkError[] = [];

    for (let start = 0; start < paths.length; start += NATIVE_DELETE_SLICE) {
      const slice = paths.slice(start, start + NATIVE_DELETE_SLICE);

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- slices run one at a time so a cut-off slice ends the delete before another overlaps it
        const sliceResult = await this.#run(
          undefined,
          // `o.signal` is always set here: the constructor signal, the
          // timeout's, or both merged.
          (o) => deleteMany(slice, { ...bulkOpts, signal: o?.signal }),
          false
        );

        results.push(...sliceResult.results);
        errors.push(...(sliceResult.errors ?? []));
      } catch (error) {
        const wrapped = FilesError.wrap(error);

        if (!wrapped.aborted) {
          if (start === 0) {
            throw wrapped;
          }

          for (const path of slice) {
            errors.push({ error: wrapped, key: path });
          }

          continue;
        }

        for (const path of paths.slice(start)) {
          errors.push({ error: wrapped, key: path });
        }

        break;
      }
    }

    return errors.length === 0 ? { results } : { errors, results };
  }

  copy(from: string, to: string, opts?: CopyOptions): Promise<void> {
    const ctx: ActionContext & { type: "copy" } = {
      from,
      to,
      type: "copy",
    };

    return this.#writeAction(ctx, () => {
      const condition = snapshotCopyCondition(opts?.condition);

      if (condition) {
        ctx.condition = "conditional-copy";
      }

      return this.#dispatch(
        condition
          ? {
              destination: condition.destination,
              from,
              kind: "copy",
              mode: "conditional",
              options: toOperationOptions(opts),
              source: condition.source,
              to,
            }
          : {
              from,
              kind: "copy",
              options: toOperationOptions(opts),
              to,
            },
        (op) => this.#perform(op)
      );
    });
  }

  /**
   * Move (rename) `from` to `to`, resolving to `void`. A failure (e.g. a
   * missing source) **throws** a {@link FilesError}.
   *
   * Uses the adapter's native rename when it has one (the local filesystem,
   * FTP, SFTP, WebDAV, Cloudinary, and the in-memory adapter) and otherwise
   * falls back to `copy()` then `delete()` — the same two-step every object
   * store does, since none offer an atomic move. The
   * fallback is therefore **not atomic**: a crash between the copy and the
   * delete can leave the object at both keys.
   *
   * Moving a key onto itself (`from === to`, after the client `prefix` is
   * applied) is a no-op — the fallback would otherwise copy the object onto
   * itself and then delete it, destroying it.
   *
   * Honors the client's `prefix`; the action hook reports the keys the caller
   * passed, not the internal prefixed paths.
   */
  move(from: string, to: string, opts?: OperationOptions): Promise<void> {
    const ctx: ActionContext & { type: "move" } = {
      from,
      to,
      type: "move",
    };

    return this.#writeAction(ctx, () =>
      this.#dispatch({ from, kind: "move", options: opts, to }, (op) =>
        this.#perform(op)
      )
    );
  }

  async #move(
    fromPath: string,
    toPath: string,
    progress: MoveProgress,
    opts?: OperationOptions
  ): Promise<void> {
    if (fromPath === toPath) {
      return;
    }

    if (
      this.#adapter.move &&
      !copiesToMove(this.#adapter.move, fromPath, toPath)
    ) {
      await this.#adapter.move(fromPath, toPath, opts);

      return;
    }

    // A retry after a failed delete repeats only the delete. Copying again
    // moves every byte twice, and fails with `NotFound` when the delete went
    // through and only its response was lost.
    if (!progress.copied) {
      await this.#adapter.copy(fromPath, toPath, opts);
      progress.copied = true;
    }

    // Not every adapter can stop a copy. The caller of a move that was aborted
    // during one may have written the source again since.
    throwIfAborted(opts?.signal);

    const repeated = progress.deleting;
    progress.deleting = true;

    try {
      await this.#adapter.delete(fromPath, opts);
    } catch (error) {
      // A provider may refuse to delete a key it doesn't have. When an earlier
      // delete went out, that means the source is gone, as it should be.
      const gone = error instanceof FilesError && error.code === "NotFound";

      if (!(repeated && gone)) {
        throw error;
      }
    }
  }

  list(opts?: ListOptions): Promise<ListResult> {
    const ctx: ActionContext = { type: "list" };

    return this.#action(ctx, () =>
      this.#dispatch({ kind: "list", options: opts }, (op) => this.#perform(op))
    );
  }

  /**
   * Iterate every object, transparently following the cursor across pages.
   *
   * `list()` returns one page plus a `cursor`; most callers actually want
   * "walk everything under this prefix", which means a manual cursor loop.
   * This is that loop as an async iterable:
   *
   * ```ts
   * for await (const file of files.listAll({ prefix: "avatars/" })) {
   *   console.log(file.key, file.size);
   * }
   * ```
   *
   * `prefix` scopes the walk and `limit` sets the page size (how many keys
   * each underlying `list()` fetches), not a total cap — pass a `cursor` to
   * resume from a prior position. Each page is a real `list()` call, so it
   * honors the client `prefix`, retries/timeouts, and fires one `onAction`
   * `list` hook per page. Stop early by `break`ing out of the loop; no further
   * pages are fetched.
   *
   * @yields {FileInfo} each stored object's metadata (no body), one page at a time, following the cursor.
   */
  async *listAll(opts?: ListOptions): AsyncGenerator<FileInfo, void> {
    // `delimiter` would collapse nested keys into folders, so `listAll` would
    // silently walk only the top level. It yields objects, so strip it and
    // always walk the full tree; use `list()` directly for the folder view.
    // oxlint-disable-next-line sonarjs/no-unused-vars -- destructure-omit strips delimiter so listAll always walks the full tree
    const { delimiter: _delimiter, ...rest } = opts ?? {};
    let { cursor } = rest;

    do {
      // eslint-disable-next-line no-await-in-loop -- pagination: each page's cursor comes from the previous response.
      const page = await this.list(cursor ? { ...rest, cursor } : rest);
      yield* page.items;
      ({ cursor } = page);
    } while (cursor);
  }

  /**
   * Find objects whose key matches `pattern`, walking every page like
   * {@link listAll}.
   *
   * `pattern` is a glob by default (standard glob via picomatch: `*` stays
   * within a path segment, `**` spans segments, `?` is one character, plus
   * `[a-z]` classes, `{a,b}` braces, and `!` negation). Pass a `RegExp`, or
   * `match: "regex" | "substring" | "exact"`, to switch how a string is
   * interpreted (see {@link SearchMatch}). Matching is against the
   * caller-facing key, so the instance `prefix` is already stripped.
   *
   * ```ts
   * for await (const file of files.search("photos/*.jpg")) {
   *   console.log(file.key, file.size);
   * }
   * // "**" spans path segments — every object under uploads/, at any depth:
   * const all = await Array.fromAsync(files.search("uploads/**"));
   * ```
   *
   * For a glob, the literal head is pushed down as a `list()` prefix so the
   * walk is scoped (`uploads/2024/*.pdf` only lists the `uploads/2024` prefix);
   * for other modes pass {@link SearchOptions.prefix} to bound it. Search reads
   * every page under that prefix — use {@link SearchOptions.maxResults} or
   * `break` to stop early. Matching against `file.key` reuses the same page walk
   * as {@link listAll}, so retries/timeouts and the `onAction` `list` hook apply
   * per page.
   *
   * @yields {FileInfo} each matching object, following the cursor across pages.
   */
  async *search(
    pattern: string | RegExp,
    opts?: SearchOptions
  ): AsyncGenerator<FileInfo, void> {
    const {
      prefix,
      limit,
      maxResults,
      match = "glob",
      caseInsensitive = false,
      ...rest
    } = opts ?? {};

    // `0` is a valid "no matches wanted"; a negative, fractional, or `NaN` cap
    // would otherwise yield nothing, one extra match, or everything.
    if (
      maxResults !== undefined &&
      !(Number.isSafeInteger(maxResults) && maxResults >= 0)
    ) {
      throw new FilesError(
        "Invalid",
        `maxResults must be a non-negative integer; got ${String(maxResults)}`
      );
    }

    if (maxResults === 0) {
      return;
    }

    const matches = buildSearchMatcher(pattern, match, caseInsensitive);

    // Only a glob carries an inferable literal prefix, and only when matching
    // case-sensitively (a provider prefix filter can't be case-folded).
    const isCaseSensitiveGlob =
      isString(pattern) && match === "glob" && !caseInsensitive;

    const walkPrefix =
      prefix ?? (isCaseSensitiveGlob ? globPrefix(pattern) : "");

    const listOpts: ListOptions = { ...rest };

    if (walkPrefix) {
      listOpts.prefix = walkPrefix;
    }

    if (limit !== undefined) {
      listOpts.limit = limit;
    }

    let yielded = 0;

    for await (const file of this.listAll(listOpts)) {
      if (matches(file.key)) {
        yield file;
        yielded += 1;

        if (maxResults !== undefined && yielded >= maxResults) {
          return;
        }
      }
    }
  }

  /**
   * Return a URL the caller can use to fetch `key`.
   *
   * The exact URL kind depends on the adapter — see {@link Adapter.url}
   * for the per-provider behavior. In short: signing adapters (S3, R2
   * HTTP, MinIO, DigitalOcean Spaces, Storj, Hetzner, Akamai, Backblaze B2,
   * Wasabi, Tigris) return an expiring presigned URL by default;
   * Vercel-Blob-public returns its permanent CDN URL; Vercel-Blob-private
   * mints a presigned GET; configurations with no URL primitive (R2
   * binding without `publicBaseUrl`/HTTP creds) throw.
   *
   * **Pass raw keys.** URLs built against a `publicBaseUrl` or Vercel Blob's
   * fast path percent-encode each key segment (and neutralize `.` / `..`
   * segments) for you, so a pre-encoded key is double-encoded.
   */
  url(key: string, opts?: UrlOptions): Promise<string> {
    const ctx: ActionContext = { key, type: "url" };

    return this.#action(ctx, () =>
      this.#dispatch({ key, kind: "url", options: opts }, (op) =>
        this.#perform(op)
      )
    );
  }

  signedUploadUrl(key: string, opts: SignUploadOptions): Promise<SignedUpload> {
    const ctx: ActionContext & { type: "signedUploadUrl" } = {
      key,
      type: "signedUploadUrl",
    };

    return this.#writeAction(ctx, () =>
      this.#dispatch({ key, kind: "signedUploadUrl", options: opts }, (op) =>
        this.#perform(op)
      )
    );
  }

  /**
   * Discard the provider-side session behind a persisted resumable-upload
   * token (`control.toJSON()`) without finishing the upload — the
   * cross-process counterpart to {@link UploadControl.abort}. A control
   * rebuilt with `UploadControl.from(token)` has no adapter until it's passed
   * to `upload()`, so its own `abort()` can't reach the provider; call this
   * instead. `key` is the same logical key the upload targeted, and the token
   * must match it (and this instance's adapter), or this throws.
   *
   * Does what `abort()` does mid-upload: S3 and the S3-compatible adapters
   * issue `AbortMultipartUpload`; GCS, Firebase Storage, Google Drive,
   * OneDrive, SharePoint, and Supabase cancel the session URL; `fs`, FTP, and
   * SFTP remove the staged partial; Appwrite deletes the partial file.
   * Providers with no cancel primitive (Azure, Dropbox, Cloudinary, Vercel
   * Blob) let the session expire on its own, and in-process sessions (Box,
   * Bun S3, memory) don't outlive their process, so for those this resolves
   * without a provider call. A session that's already gone (completed or
   * discarded) is not an error, but a cancel the provider refuses rejects.
   * Throws on an adapter without resumable uploads, and `ReadOnly` on a
   * {@link Files.readonly} view.
   *
   * Reports through {@link FilesHooks} like the other write verbs — one
   * `onAction` with `type: "abortUpload"` and the caller's `key`, `onError` on
   * a rejection, `onRetry` per retried discard. It isn't a
   * {@link FilesOperation}, though, so plugin `wrap`s don't see it.
   */
  abortUpload(
    key: string,
    session: ResumableUploadSession,
    opts?: OperationOptions
  ): Promise<void> {
    const ctx: ActionContext & { type: "abortUpload" } = {
      key,
      type: "abortUpload",
    };

    return this.#writeAction(ctx, async () => {
      if (!this.#adapter.resumableUpload) {
        throw new FilesError(
          "Unsupported",
          `${this.#adapter.name}: pause-able/resumable uploads are not supported by this adapter`
        );
      }

      if (!(isObject(session) && isString(session.provider))) {
        throw new FilesError(
          "Invalid",
          "abortUpload() needs the resumable-upload session token from control.toJSON()."
        );
      }

      const driver = this.#adapter.resumableUpload(this.#path(key), {});

      try {
        // Throws when the token belongs to another key, bucket, or provider —
        // never discard a session this call wasn't pointed at.
        driver.adopt(session);
      } catch (error) {
        throw FilesError.wrap(error);
      }

      try {
        await this.#run(opts, () => driver.discard(), true, ctx);
      } catch (error) {
        // Already completed or discarded: the session is gone either way.
        if (error instanceof FilesError && error.code === "NotFound") {
          return;
        }

        throw error;
      }
    });
  }

  // eslint-disable-next-line complexity -- retry, timeout, abort, and hook settlement deliberately share one attempt loop
  async #run<O extends OperationOptions, T>(
    opts: O | undefined,
    fn: (opts: O | undefined) => Promise<T>,
    retryable = true,
    ctx?: ActionContext
  ): Promise<T> {
    // oxlint-disable-next-line sonarjs/no-unused-vars -- destructure-omit strips retries/timeout from the options the adapter sees
    const { retries: _retries, timeout: _timeout, ...adapterOpts } = opts ?? {};
    // SAFETY: `adapterOpts` is `opts` minus `retries` / `timeout` — two
    // `OperationOptions` fields every `O` inherits and no adapter reads — so
    // it is still an `O` for the adapter call; TS types a rest object as
    // `Omit`, which loses that.
    const baseOpts = opts ? (adapterOpts as O) : undefined;
    const retryOptions = opts?.retries ?? this.#defaults.retries;
    const maxAttempts = maxRetries(retryOptions, retryable);

    const signals = [this.#defaults.signal, opts?.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined
    );

    // oxlint-disable-next-line eslint/no-unreachable-loop -- retry loop: the catch branch falls through to the next attempt, which the rule's CFG can't see
    for (let attempt = 0; ; attempt += 1) {
      const runtime = mergeSignals(
        signals,
        opts?.timeout ?? this.#defaults.timeout
      );

      // SAFETY: `signal` is itself an `OperationOptions` field on every `O`;
      // spreading `baseOpts` and overriding it yields an `O` (TS types the
      // spread as an anonymous object).
      const attemptOpts = runtime.signal
        ? ({ ...baseOpts, signal: runtime.signal } as O)
        : baseOpts;

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- retry loop is sequential: each attempt must resolve before deciding to retry
        return await runWithSignal(runtime.signal, () => fn(attemptOpts));
      } catch (error) {
        const wrapped = runtime.signal?.aborted
          ? abortError(runtime.signal.reason)
          : FilesError.wrap(error);

        if (!canRetry(wrapped, attempt, maxAttempts)) {
          throw wrapped;
        }

        const delayMs = retryBackoff(retryOptions, attempt + 1, wrapped);

        if (ctx && this.#hooks?.onRetry) {
          emitHook(this.#hooks.onRetry, {
            attempt: attempt + 1,
            ...(ctx.condition !== undefined && { condition: ctx.condition }),
            delayMs,
            error: wrapped,
            from: ctx.from,
            key: ctx.key,
            maxRetries: maxAttempts,
            to: ctx.to,
            type: ctx.type,
          });
        }

        const wait = mergeSignals(signals);

        try {
          // eslint-disable-next-line no-await-in-loop -- sequential backoff between retry attempts.
          await sleep(delayMs, wait.signal);
        } finally {
          wait.cleanup?.();
        }
      } finally {
        runtime.cleanup?.();
      }
    }
  }

  #path(key: string, label = "key"): string {
    assertValidKey(key, label);

    if (!this.#prefix) {
      return key;
    }

    const normalized = key.replace(/^\/+/u, "");
    // A key of only slashes strips to nothing, which would address the
    // prefix's own `prefix/` folder marker rather than an object under it.
    assertValidKey(normalized, label);
    assertNoRelativeSegments(normalized, label);

    return `${this.#prefix}/${normalized}`;
  }

  #assertWritable(operation: WriteActionType): void {
    if (!this.#isReadOnly) {
      return;
    }

    throw new FilesError(
      "ReadOnly",
      `Cannot call ${operation}() on a read-only Files instance.`
    );
  }

  #unsupportedConditional(operation: string): never {
    throw new FilesError(
      "Unsupported",
      `${this.#adapter.name}: ${operation} are not supported by this adapter`
    );
  }

  #assertDelimiterSupported(opts?: ListOptions): void {
    if (opts?.delimiter === undefined) {
      return;
    }

    if (opts.delimiter === "") {
      throw new FilesError("Invalid", "delimiter must be a non-empty string");
    }

    const support = normalizeDelimiterSupport(this.#declared().delimiter);

    if (support === false) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: directory-style listing (delimiter) is not supported by this adapter`
      );
    }

    if (!delimiterAllowed(support, opts.delimiter)) {
      throw new FilesError(
        "Unsupported",
        `${this.#adapter.name}: only the "/" delimiter is supported by this adapter`
      );
    }
  }

  async #storedFile(
    downloaded: StoredFile,
    range: ByteRange | undefined
  ): Promise<StoredFile> {
    const file = range ? await requireRangedBytes(downloaded) : downloaded;

    if (!this.#prefix) {
      return file;
    }

    // `name` is an alias for the full key (see createStoredFile), so strip it
    // alongside `key` — otherwise the result is internally inconsistent.
    return {
      ...file,
      key: this.#stripPrefix(file.key),
      name: this.#stripPrefix(file.name),
    };
  }

  #fileInfo(info: FileInfo): FileInfo {
    return this.#prefix ? { ...info, key: this.#stripPrefix(info.key) } : info;
  }

  #uploadResult(result: UploadResult): UploadResult {
    return this.#prefix
      ? { ...result, key: this.#stripPrefix(result.key) }
      : result;
  }

  #stripPrefix(key: string): string {
    const scoped = `${this.#prefix}/`;

    return key.startsWith(scoped) ? key.slice(scoped.length) : key;
  }

  /**
   * Map a provider event's storage key onto this instance, for
   * `files-sdk/events`: `null` when it falls outside the instance `prefix`
   * (a multi-tenant bucket must not leak another tenant's keys), else the
   * prefix stripped and the event folded through each plugin's
   * {@link FilesPlugin.event} hook, innermost first. Symbol-keyed, so it stays
   * off the instance's public surface.
   */
  [FOLD_PROVIDER_EVENT](event: FileEvent): FileEvent | null {
    let folded: FileEvent | null = event;

    if (this.#prefix) {
      const scoped = `${this.#prefix}/`;

      if (!event.key.startsWith(scoped) || event.key === scoped) {
        return null;
      }

      folded = { ...event, key: event.key.slice(scoped.length) };
    }

    const plugins = this.#plugins ?? [];

    for (let i = plugins.length - 1; i >= 0 && folded; i -= 1) {
      const hook = plugins[i]?.event;

      if (hook) {
        folded = hook(folded);
      }
    }

    return folded;
  }
}

/**
 * Author a {@link FilesPlugin.wrap} as a per-verb map instead of a single
 * function over the whole {@link FilesOperation} union. List only the verbs you
 * care about — each handler is typed to its own op and a same-kind `next` — and
 * every other verb passes straight through untouched.
 *
 * ```ts
 * const encryption = (key: CryptoKey): FilesPlugin => ({
 *   name: "encryption",
 *   wrap: handlers({
 *     upload: (op, next) =>
 *       seal(op.body, key).then(({ body, iv }) =>
 *         next({ ...op, body, options: { ...op.options, metadata: { ...op.options?.metadata, iv } } })
 *       ),
 *     download: (op, next) => next(op).then((file) => unseal(file, key)),
 *   }),
 * });
 * ```
 *
 * The internal casts are confined here so plugin authors never write one.
 */
export const handlers = (
  map: PluginHandlers
): NonNullable<FilesPlugin["wrap"]> => {
  const wrap = (
    op: FilesOperation,
    next: InternalNext
  ): Promise<AnyOperationResult> => {
    // SAFETY: `map[op.kind]` is the handler registered for exactly this
    // `op.kind`, so the `op` (and `next`) it receives here satisfy its
    // narrower per-verb parameter types; the erased signature only forgets
    // that pairing.
    const handler = map[op.kind] as InternalWrap | undefined;

    return handler ? handler(op, next) : next(op);
  };

  // SAFETY: the public `wrap` is the same function with its `O` left generic;
  // instantiating `O` to the whole `FilesOperation` union yields exactly
  // `wrap`'s erased signature.
  return wrap as NonNullable<FilesPlugin["wrap"]>;
};

/**
 * Construct a {@link Files} instance whose static type includes the methods
 * contributed by each plugin's `extend`. Identical to `new Files(opts)` at
 * runtime — a class constructor can't return `this & Ext` keyed off its
 * arguments, so this factory is the seam that surfaces e.g. `files.usage()` or
 * `files.image.resize(...)` on the type.
 *
 * ```ts
 * const files = createFiles({
 *   adapter: s3({ bucket: "uploads" }),
 *   plugins: [usage()],
 * });
 * files.usage(); // typed, from usage().extend
 * ```
 *
 * Plugins that only `wrap` (no `extend`) work with plain `new Files({ plugins })`
 * — they add no surface, so there is nothing extra to type.
 */
export const createFiles = <
  A extends Adapter,
  const P extends readonly FilesPlugin[],
>(
  opts: FilesOptions<A> & { plugins?: P }
): Files<A> & ExtensionsOf<P> =>
  // SAFETY: `Files.#applyExtensions` grafts each plugin's `extend` surface
  // onto the instance at construction (failing closed on collisions), so the
  // runtime object carries exactly the members `ExtensionsOf<P>` describes.
  new Files(opts) as Files<A> & ExtensionsOf<P>;
