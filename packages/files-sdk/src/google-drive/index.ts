import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import { drive } from "@googleapis/drive";
import type { drive_v3 } from "@googleapis/drive";
import { GoogleAuth, JWT, OAuth2Client } from "google-auth-library";

import type {
  Adapter,
  Body,
  FileInfo,
  ListResult,
  OffsetResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  SignedUpload,
  UploadOptions,
  UploadResult,
} from "../index.js";
import {
  assertRangeHonored,
  existsByProbe,
  rangeRequestHeaders,
  rangedSize,
  resumableChunkSize,
  unsatisfiableRange,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import type { ProviderFilesErrorCode } from "../internal/errors.js";
import { isNumber, isObject, isString } from "../internal/is.js";
import { isJsonArray, isJsonObject } from "../internal/json.js";
import type { JsonObject } from "../internal/json.js";
import { toNodeReadable, toWebStream } from "../internal/node-stream";
import { createOffsetHttpDriver } from "../internal/resumable-offset-http.js";
import { trustedHttpsSessionUrl } from "../internal/resumable-session-url.js";
import { createStoredFile } from "../internal/stored-file.js";
import { compareKeys, paginateHierarchy } from "../internal/walk-paginate.js";

export interface GoogleDriveAdapterOptions {
  /**
   * Inline service-account credentials. Mints a `JWT` auth client with
   * `https://www.googleapis.com/auth/drive` scope. Mutually exclusive with
   * the other auth shapes.
   */
  credentials?: { client_email: string; private_key: string };
  /**
   * Path to a service-account JSON file. Mutually exclusive with the other
   * auth shapes.
   */
  keyFilename?: string;
  /**
   * OAuth refresh token (3-legged OAuth, end-user Drive). The adapter mints
   * fresh access tokens against `clientId`/`clientSecret`. Mutually
   * exclusive with the other auth shapes.
   */
  oauth?: { clientId: string; clientSecret: string; refreshToken: string };
  /**
   * Pre-built `@googleapis/drive` v3 client — escape hatch for callers that
   * have already wired auth (workload identity, ADC, etc.). When passed,
   * the adapter uses it directly. `signedUploadUrl()` requires an auth
   * handle to mint access tokens for the resumable session POST; if you
   * use this escape hatch, that method will throw because we can't
   * recover the underlying auth from the wrapped client in a stable way.
   */
  client?: drive_v3.Drive;
  /**
   * Domain-wide delegation subject (the user to impersonate). Only honored
   * with `credentials` or `keyFilename`.
   */
  subject?: string;
  /**
   * Shared Drive id. **Strongly recommended for service-account auth** —
   * service accounts have a 15 GB personal quota; production workloads
   * should target a Shared Drive with the service account added as a
   * member. When set, all queries scope to that Shared Drive.
   */
  driveId?: string;
  /**
   * Logical "bucket root" — virtual keys live under this folder. Falls back
   * to `GOOGLE_DRIVE_ROOT_FOLDER_ID`, then to `driveId` (a Shared Drive's id
   * is also its root folder's id), then to `"root"` (the My Drive root).
   */
  rootFolderId?: string;
  /**
   * When `true`, `upload()` also creates an `anyone with link, reader`
   * permission and `url()` returns the Drive public download URL, granting
   * that permission first so keys written by `copy()`, a resumable upload,
   * or a `signedUploadUrl()` upload are public too. When `false` (default),
   * `url()` throws — Drive has no signed URL primitive.
   *
   * Security note: this is public-by-default for the entire adapter
   * lifetime. If you need a mix of public and private files, instantiate
   * two `Files` instances or grant permissions explicitly via `raw`.
   */
  publicByDefault?: boolean;
  /**
   * LRU capacity for the in-memory virtual-key → fileId cache. Drive has
   * no native key field; every read after the first round-trips a
   * `files.list` to resolve the id, which the cache amortizes within a
   * single adapter instance. A cached id that another process deleted,
   * trashed, or replaced is dropped and re-resolved on first use. Defaults
   * to 1024.
   */
  fileIdCacheSize?: number;
}

export type GoogleDriveClient = drive_v3.Drive;

export type GoogleDriveAdapter = Adapter<GoogleDriveClient> & {
  readonly rootFolderId: string;
};

const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive";
const OCTET_STREAM = "application/octet-stream";
const PROVIDER = "google-drive";
const DEFAULT_CACHE_SIZE = 1024;

// `files.list` rejects a `pageSize` above this with a 400.
const MAX_LIST_PAGE_SIZE = 1000;

const RESUMABLE_INITIATE_URL =
  "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&supportsAllDrives=true";

/**
 * Session initiation for a key that already has a file: a `PATCH` against
 * that fileId updates it in place. A `POST` (create) would strand a
 * duplicate carrying the same virtual key, wedging later reads on it with a
 * Conflict. `parents` is create-only, so the update body must omit it.
 */
const resumableUpdateUrl = (fileId: string): string =>
  `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(fileId)}?uploadType=resumable&supportsAllDrives=true`;

// Reserved appProperties keys — used as the virtual-key index and to
// round-trip metadata Drive has no native field for. Caller metadata keys
// starting with `fsdk` are rejected at upload time to keep the namespace
// clean (see assertNoReservedMetadata).
const KEY_PROP = "fsdkKey";
const CONTENT_TYPE_PROP = "fsdkContentType";
const RESERVED_METADATA_PREFIX = "fsdk";

const FILE_FIELDS =
  "id, name, size, mimeType, md5Checksum, modifiedTime, appProperties";

// `files.get` by id still answers for a trashed file, so the per-key reads
// also ask for `trashed` and treat a trashed file as gone (`files.list`
// queries filter on `trashed=false` instead).
const GET_FIELDS = `${FILE_FIELDS}, trashed`;

const NOT_FOUND_STATUS = new Set([404]);
const UNAUTH_STATUS = new Set([401, 403]);
const CONFLICT_STATUS = new Set([409, 412]);

// Drive answers rate limiting with a 403, not a 429; Google's guidance for
// these reasons is to retry with exponential backoff, so they stay
// retryable `Provider` errors rather than `Unauthorized`.
const RATE_LIMIT_REASONS = new Set([
  "rateLimitExceeded",
  "userRateLimitExceeded",
]);

// A rejected OAuth grant — a revoked refresh token, a bad or deleted
// service-account key — comes back from Google's token endpoint as a 400
// whose `error` is an RFC 6749 code string rather than Drive's error object.
const OAUTH_REJECTED_ERRORS = new Set([
  "invalid_grant",
  "invalid_client",
  "unauthorized_client",
]);

const classifyDriveError = (
  status: number | undefined,
  reasons: readonly string[],
  oauthError: string | undefined
): ProviderFilesErrorCode => {
  if (NOT_FOUND_STATUS.has(status ?? 0)) {
    return "NotFound";
  }

  if (oauthError !== undefined && OAUTH_REJECTED_ERRORS.has(oauthError)) {
    return "Unauthorized";
  }

  if (reasons.some((reason) => RATE_LIMIT_REASONS.has(reason))) {
    return "Provider";
  }

  if (UNAUTH_STATUS.has(status ?? 0)) {
    return "Unauthorized";
  }

  if (CONFLICT_STATUS.has(status ?? 0)) {
    return "Conflict";
  }

  return "Provider";
};

const DEFAULT_MESSAGES: Record<ProviderFilesErrorCode, string> = {
  Conflict: "Conflict",
  NotFound: "Not found",
  Provider: "Drive error",
  Unauthorized: "Unauthorized",
};

// Drive's error body lists machine-readable `reason`s under `error.errors[]`
// (e.g. `userRateLimitExceeded`).
const driveErrorReasons = (data: JsonObject): string[] => {
  const details =
    isJsonObject(data.error) && isJsonArray(data.error.errors)
      ? data.error.errors
      : [];

  return details.flatMap((detail) =>
    isJsonObject(detail) && isString(detail.reason) ? [detail.reason] : []
  );
};

// The HTTP status, from the error itself or from the response it carries.
const driveErrorStatus = (cause: unknown): number | undefined => {
  if (!isObject(cause)) {
    return undefined;
  }

  if ("code" in cause && isNumber(cause.code)) {
    return cause.code;
  }

  if ("status" in cause && isNumber(cause.status)) {
    return cause.status;
  }

  return "response" in cause ? driveErrorStatus(cause.response) : undefined;
};

// googleapis surfaces failures as gaxios errors: `code`/`status` carry the
// HTTP status and `response.data` is Drive's JSON error body
// (`{ error: { message } }`). Anything else is read as a plain `message`.
export const mapDriveError = (cause: unknown): FilesError => {
  if (cause instanceof FilesError) {
    return cause;
  }

  const source = isObject(cause) ? cause : {};

  const response =
    "response" in source && isObject(source.response) ? source.response : {};

  const status = driveErrorStatus(cause);

  const data =
    "data" in response && isJsonObject(response.data) ? response.data : {};

  const errorCode = classifyDriveError(
    status,
    driveErrorReasons(data),
    isString(data.error) ? data.error : undefined
  );

  const nestedMessage = isJsonObject(data.error)
    ? data.error.message
    : undefined;

  const ownMessage =
    "message" in source && isString(source.message)
      ? source.message
      : undefined;

  const providerMessage =
    (isString(nestedMessage) ? nestedMessage : undefined) ?? ownMessage;

  if (status === 416) {
    return unsatisfiableRange(cause, providerMessage);
  }

  const message = providerMessage ?? DEFAULT_MESSAGES[errorCode];

  return new FilesError(errorCode, message, cause);
};

// A failed resumable-session initiation is a raw `fetch`, not a gaxios call:
// classify it the way `mapDriveError` classifies a gaxios failure — by status
// and by the `reason`s in Drive's JSON error body — so a rate-limited 403 stays
// retryable while a 401 or a vanished file id doesn't.
const initiationError = async (res: Response): Promise<FilesError> => {
  // oxlint-disable-next-line github/no-then -- best-effort read: swallow the body-read error and use "" when building the failure message
  const text = await res.text().catch(() => "");
  let data: unknown;

  try {
    data = JSON.parse(text);
  } catch {
    // Not JSON — classify by status alone.
  }

  const { code } = mapDriveError({ response: { data, status: res.status } });

  return new FilesError(
    code,
    `google-drive: resumable session initiation failed: ${res.status} ${res.statusText} ${text}`.trim()
  );
};

// Drive's `q` syntax: backslash escapes single quote.
const escapeQueryValue = (value: string): string =>
  value.replaceAll("\\", "\\\\").replaceAll("'", "\\'");

const basename = (key: string): string => {
  const idx = key.lastIndexOf("/");

  return idx === -1 ? key : key.slice(idx + 1);
};

const assertNoReservedMetadata = (
  metadata: Record<string, string> | undefined
): void => {
  if (!metadata) {
    return;
  }

  for (const k of Object.keys(metadata)) {
    if (k.startsWith(RESERVED_METADATA_PREFIX)) {
      throw new FilesError(
        "Invalid",
        `google-drive: metadata key '${k}' is reserved (the '${RESERVED_METADATA_PREFIX}' prefix is used by the adapter for bookkeeping).`
      );
    }
  }
};

// Drive caps each custom property at 124 bytes of UTF-8, key and value
// together. An oversized one fails the whole request with a 400 that would
// otherwise be retried as a transient Provider error, so reject it up front
// with an `Invalid` (never retried) error that names the limit.
const MAX_APP_PROPERTY_BYTES = 124;

const utf8Length = (value: string): number =>
  new TextEncoder().encode(value).byteLength;

const assertAppPropertiesFit = (props: Record<string, string>): void => {
  for (const [name, value] of Object.entries(props)) {
    const size = utf8Length(name) + utf8Length(value);

    if (size > MAX_APP_PROPERTY_BYTES) {
      throw new FilesError(
        "Invalid",
        `google-drive: appProperty '${name}' is ${size} bytes (UTF-8 key + value), over Drive's ${MAX_APP_PROPERTY_BYTES}-byte limit per property. Keys are stored in '${KEY_PROP}', so a key can be at most ${MAX_APP_PROPERTY_BYTES - utf8Length(KEY_PROP)} bytes; each metadata key + value (and the content type) must fit in ${MAX_APP_PROPERTY_BYTES} bytes.`
      );
    }
  }
};

class LRU<V> {
  readonly #map = new Map<string, V>();
  readonly #cap: number;
  constructor(cap: number) {
    this.#cap = Math.max(1, cap);
  }
  get(key: string): V | undefined {
    const v = this.#map.get(key);

    if (v === undefined) {
      return undefined;
    }

    this.#map.delete(key);
    this.#map.set(key, v);

    return v;
  }
  set(key: string, value: V): void {
    if (this.#map.has(key)) {
      this.#map.delete(key);
    }

    this.#map.set(key, value);

    if (this.#map.size > this.#cap) {
      const oldest = this.#map.keys().next().value;

      if (oldest !== undefined) {
        this.#map.delete(oldest);
      }
    }
  }
  delete(key: string): void {
    this.#map.delete(key);
  }
}

interface NormalizedBody {
  stream: Readable;
  contentType: string;
  contentLength?: number;
}

const normalizeBody = async (
  body: Body,
  contentTypeHint?: string
): Promise<NormalizedBody> => {
  if (isString(body)) {
    const buf = Buffer.from(body, "utf-8");

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? "text/plain; charset=utf-8",
      stream: Readable.from(buf),
    };
  }

  if (body instanceof Uint8Array) {
    const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? OCTET_STREAM,
      stream: Readable.from(buf),
    };
  }

  if (body instanceof ArrayBuffer) {
    const buf = Buffer.from(body);

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? OCTET_STREAM,
      stream: Readable.from(buf),
    };
  }

  if (ArrayBuffer.isView(body)) {
    const buf = Buffer.from(body.buffer, body.byteOffset, body.byteLength);

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? OCTET_STREAM,
      stream: Readable.from(buf),
    };
  }

  if (body instanceof Blob) {
    const buf = Buffer.from(await body.arrayBuffer());

    return {
      contentLength: buf.byteLength,
      contentType: contentTypeHint ?? (body.type || OCTET_STREAM),
      stream: Readable.from(buf),
    };
  }

  return {
    contentType: contentTypeHint ?? OCTET_STREAM,
    stream: toNodeReadable(body),
  };
};

// Thread the operation's AbortSignal into a googleapis method-options arg.
// `MethodOptions` extends gaxios `GaxiosOptions`, whose `signal` is typed
// `any`, so a web `AbortSignal` passes through unchanged. Returns `undefined`
// when there's no signal so we don't alter the call when cancellation isn't
// requested.
const signalOpts = (
  signal: AbortSignal | undefined
): { signal: AbortSignal } | undefined => (signal ? { signal } : undefined);

// What `responseType: "arraybuffer"` hands back across runtimes: an
// ArrayBuffer in browsers/Workers, a Buffer (or other view) under Node, or —
// from a custom transport — text. `toUint8` is the runtime check that the
// payload is one of these; anything else is a provider error.
type DriveMediaPayload = ArrayBuffer | ArrayBufferView | string;

const toUint8 = (data: DriveMediaPayload): Uint8Array => {
  if (data instanceof Uint8Array) {
    return data;
  }

  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }

  // Any other view, a Node Buffer included.
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }

  if (isString(data)) {
    return new TextEncoder().encode(data);
  }

  throw new FilesError(
    "Provider",
    "google-drive: unexpected response payload shape"
  );
};

// The request-body shape the generated Drive types accept for appProperties.
type AppProperties = NonNullable<drive_v3.Schema$File["appProperties"]>;

// Drive MERGES appProperties on update — a key is only removed by sending it
// as `null` — so an overwrite that sets fewer metadata keys than the previous
// version would otherwise keep the stale ones. Every other adapter replaces
// metadata wholesale on overwrite; match that by nulling out the existing
// keys the new upload doesn't set.
const overwriteProps = (
  next: Record<string, string>,
  existing: Record<string, string>
) => {
  const merged: Record<string, string | null> = {};

  for (const k of Object.keys(existing)) {
    if (!(k in next)) {
      merged[k] = null;
    }
  }

  Object.assign(merged, next);

  // SAFETY: the generated Drive types declare appProperties values as
  // `string`, but the API documents `null` as the clear-on-update sentinel,
  // so the request body legitimately carries the nulls the type forbids.
  return merged as AppProperties;
};

type FileMeta = Omit<FileInfo, "key">;

// A trashed file still answers `files.get` by id, but the key no longer names
// a live object, so read it as gone (a fresh lookup excludes it too).
const assertNotTrashed = (file: drive_v3.Schema$File, key: string): void => {
  if (file.trashed) {
    throw new FilesError("NotFound", `Not found: ${key}`);
  }
};

// The subset of a Drive `files` resource the resumable finalize response
// carries (restricted to the `fields` requested at session initiation).
interface ResumableUploadResult {
  id?: string;
  size?: string | number;
  md5Checksum?: string;
  mimeType?: string;
  modifiedTime?: string;
}

const fileToMeta = (file: drive_v3.Schema$File): FileMeta => {
  const props: Record<string, string> = file.appProperties ?? {};
  const userMeta: Record<string, string> = {};

  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith(RESERVED_METADATA_PREFIX)) {
      continue;
    }

    if (isString(v)) {
      userMeta[k] = v;
    }
  }

  const ct = props[CONTENT_TYPE_PROP] ?? file.mimeType ?? OCTET_STREAM;

  return {
    contentType: ct,
    ...(file.md5Checksum && { etag: file.md5Checksum }),
    ...(file.modifiedTime && {
      lastModified: new Date(file.modifiedTime).getTime(),
    }),
    ...(Object.keys(userMeta).length > 0 && { metadata: userMeta }),
    size: Number(file.size ?? 0),
  };
};

type AuthHandle = JWT | GoogleAuth | OAuth2Client;

interface DriveWriteResponse {
  data: drive_v3.Schema$File;
}

// Query params every Drive call carries so Shared Drive items are visible.
interface SharedDriveParams {
  supportsAllDrives: true;
  includeItemsFromAllDrives: true;
  corpora?: string;
  driveId?: string;
}

const buildAuth = (opts: GoogleDriveAdapterOptions): AuthHandle | undefined => {
  const subject = opts.subject ?? readEnv("GOOGLE_DRIVE_SUBJECT");

  if (opts.credentials) {
    return new JWT({
      email: opts.credentials.client_email,
      key: opts.credentials.private_key,
      scopes: [DRIVE_SCOPE],
      ...(subject && { subject }),
    });
  }

  if (opts.keyFilename) {
    return new GoogleAuth({
      keyFile: opts.keyFilename,
      scopes: [DRIVE_SCOPE],
      ...(subject && { clientOptions: { subject } }),
    });
  }

  if (opts.oauth) {
    const o = new OAuth2Client({
      clientId: opts.oauth.clientId,
      clientSecret: opts.oauth.clientSecret,
    });

    o.setCredentials({ refresh_token: opts.oauth.refreshToken });

    return o;
  }

  const envEmail = readEnv("GOOGLE_DRIVE_CLIENT_EMAIL");
  const envKey = readEnv("GOOGLE_DRIVE_PRIVATE_KEY");

  if (envEmail && envKey) {
    return new JWT({
      email: envEmail,
      // Env files and CI secrets often carry the PEM's newlines as literal
      // `\n` escapes; restore them so the key parses.
      key: envKey.replaceAll("\\n", "\n"),
      scopes: [DRIVE_SCOPE],
      ...(subject && { subject }),
    });
  }

  const envKeyFile = readEnv("GOOGLE_DRIVE_KEY_FILE");

  if (envKeyFile) {
    return new GoogleAuth({
      keyFile: envKeyFile,
      scopes: [DRIVE_SCOPE],
      ...(subject && { clientOptions: { subject } }),
    });
  }

  return undefined;
};

export const googleDrive = (
  opts: GoogleDriveAdapterOptions = {}
): GoogleDriveAdapter => {
  let driveClient: drive_v3.Drive;
  let authForTokens: AuthHandle | undefined;

  if (opts.client) {
    driveClient = opts.client;
    // No reliable public surface to recover the auth from a pre-built
    // client, so signedUploadUrl() will refuse with a clear message.
    // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined = no auth handle available; null would misrepresent it as an intentional value
    authForTokens = undefined;
  } else {
    const built = buildAuth(opts);

    if (!built) {
      throw new FilesError(
        "Invalid",
        "google-drive adapter: missing auth. Pass `credentials`, `keyFilename`, `oauth`, or `client`. Env fallbacks: GOOGLE_DRIVE_CLIENT_EMAIL + GOOGLE_DRIVE_PRIVATE_KEY, or GOOGLE_DRIVE_KEY_FILE."
      );
    }

    authForTokens = built;
    // SAFETY: `@googleapis/drive` accepts a google-auth-library
    // `JWT`/`GoogleAuth`/`OAuth2Client` as `auth`, but resolves its own nested
    // copy of google-auth-library, so the identical classes are nominally
    // distinct to TS (`#private` members) and no direct assertion is comparable.
    driveClient = drive({ auth: built as never, version: "v3" });
  }

  const driveId = opts.driveId ?? readEnv("GOOGLE_DRIVE_ID");

  const rootFolderId =
    opts.rootFolderId ??
    readEnv("GOOGLE_DRIVE_ROOT_FOLDER_ID") ??
    driveId ??
    "root";

  const publicByDefault = opts.publicByDefault ?? false;

  const fileIdCache = new LRU<string>(
    opts.fileIdCacheSize ?? DEFAULT_CACHE_SIZE
  );

  const sharedDriveParams: SharedDriveParams = {
    includeItemsFromAllDrives: true,
    supportsAllDrives: true,
    ...(driveId && { corpora: "drive", driveId }),
  };

  /**
   * Look up the fileId carrying virtual key `key` with a fresh `files.list`,
   * returning `undefined` when no file carries it. Skips the id cache on
   * read (writes use this to decide create-vs-update, and a stale cache
   * entry would mask an external delete or rewrite) but populates it on a
   * hit.
   */
  // Find the Drive file carrying `key`, with its current appProperties so an
  // overwrite can clear the ones it no longer sets (see `overwriteProps`).
  const lookupFile = async (
    key: string,
    signal?: AbortSignal
  ): Promise<
    { id: string; appProperties: Record<string, string> } | undefined
  > => {
    const q = `appProperties has { key='${KEY_PROP}' and value='${escapeQueryValue(key)}' } and '${escapeQueryValue(rootFolderId)}' in parents and trashed=false`;
    let res: { data: drive_v3.Schema$FileList };

    try {
      res = await driveClient.files.list(
        {
          ...sharedDriveParams,
          fields: "files(id, appProperties)",
          pageSize: 2,
          q,
        },
        signalOpts(signal)
      );
    } catch (error) {
      throw mapDriveError(error);
    }

    const files = res.data.files ?? [];

    if (files.length === 0) {
      return undefined;
    }

    if (files.length > 1) {
      throw new FilesError(
        "Conflict",
        `google-drive: multiple files share virtual key '${key}'. Resolve via raw client.`
      );
    }

    const id = files[0]?.id;

    if (!id) {
      throw new FilesError(
        "Provider",
        `google-drive: list returned no fileId for ${key}`
      );
    }

    fileIdCache.set(key, id);

    return {
      appProperties: files[0]?.appProperties ?? {},
      id,
    };
  };

  const lookupFileId = async (
    key: string,
    signal?: AbortSignal
  ): Promise<string | undefined> => {
    const found = await lookupFile(key, signal);

    return found?.id;
  };

  // Confirm a cached fileId still names a live file: Drive's `files.get`
  // answers for a trashed file, which the lookup query excludes.
  const assertLiveFileId = async (
    key: string,
    fileId: string,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    const res = await driveClient.files.get(
      { ...sharedDriveParams, fields: "id, trashed", fileId },
      signalOpts(signal)
    );

    assertNotTrashed(res.data, key);
  };

  /**
   * Run `fn` against the fileId carrying `key`. A cached id can go stale:
   * another process (or the Drive UI) may delete or trash the file and write
   * the key again under a new id. So when `fn` answers NotFound for a cached
   * id, evict it and run `fn` once more against a fresh `files.list` lookup;
   * a miss there is authoritative. `verify` first checks a cached id is live
   * (not trashed) for operations whose own call wouldn't say, such as a
   * delete or a copy that would otherwise act on a trashed file.
   */
  const withFileId = async <T>(
    key: string,
    signal: AbortSignal | undefined,
    fn: (fileId: string) => Promise<T>,
    { verify = false }: { verify?: boolean } = {}
  ): Promise<T> => {
    const cached = fileIdCache.get(key);

    if (cached !== undefined) {
      try {
        if (verify) {
          await assertLiveFileId(key, cached, signal);
        }

        return await fn(cached);
      } catch (error) {
        const mapped = mapDriveError(error);

        if (mapped.code !== "NotFound") {
          throw mapped;
        }

        fileIdCache.delete(key);
      }
    }

    const id = await lookupFileId(key, signal);

    if (id === undefined) {
      throw new FilesError("NotFound", `Not found: ${key}`);
    }

    return await fn(id);
  };

  // Create the file for `key`, or replace the one already carrying it.
  const writeFile = async (
    key: string,
    content: Awaited<ReturnType<typeof normalizeBody>>,
    appProperties: Record<string, string>,
    existing: Awaited<ReturnType<typeof lookupFile>>,
    options: UploadOptions | undefined
  ): Promise<DriveWriteResponse> => {
    const params = {
      ...sharedDriveParams,
      fields: "id, size, mimeType, md5Checksum, modifiedTime",
      media: { body: content.stream, mimeType: content.contentType },
    };

    const requestBody = {
      mimeType: content.contentType,
      name: basename(key),
    };

    return existing === undefined
      ? await driveClient.files.create(
          {
            ...params,
            requestBody: {
              ...requestBody,
              appProperties,
              parents: [rootFolderId],
            },
          },
          signalOpts(options?.signal)
        )
      : await driveClient.files.update(
          {
            ...params,
            fileId: existing.id,
            requestBody: {
              ...requestBody,
              appProperties: overwriteProps(
                appProperties,
                existing.appProperties
              ),
            },
          },
          signalOpts(options?.signal)
        );
  };

  // The adapter-wide `anyone, reader` grant behind `publicByDefault`. Drive
  // keeps a single `anyone` permission per file (id `anyoneWithLink`), so a
  // repeat grant updates it rather than adding another.
  const grantPublicRead = async (
    fileId: string,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    await driveClient.permissions.create(
      {
        ...sharedDriveParams,
        fileId,
        requestBody: { role: "reader", type: "anyone" },
      },
      signalOpts(signal)
    );
  };

  // A resumable session is opened with a bearer token minted from the auth
  // handle, which an adapter built from a pre-built `client` doesn't have — so
  // `resumableUpload` is only attached when it can work, and
  // `capabilities.resumable` (derived from it) follows.
  const resumableUploadWith =
    (tokens: AuthHandle) =>
    (
      key: string,
      resumableOpts: ResumableDriverOptions
    ): OffsetResumableDriver => {
      let contentType = OCTET_STREAM;
      let total = 0;

      return createOffsetHttpDriver({
        async open(meta) {
          assertNoReservedMetadata(resumableOpts.metadata);
          ({ contentType } = meta);
          ({ total } = meta);

          const nextProps = {
            [KEY_PROP]: key,
            [CONTENT_TYPE_PROP]: meta.contentType,
            ...resumableOpts.metadata,
          };

          assertAppPropertiesFit(nextProps);
          const tokenResp = await tokens.getAccessToken();
          const token = isString(tokenResp) ? tokenResp : tokenResp?.token;

          if (!token) {
            throw new FilesError(
              "Provider",
              "google-drive: failed to mint access token for resumable upload session"
            );
          }

          const existing = await lookupFile(key);
          const existingId = existing?.id;

          const fields = `&fields=${encodeURIComponent(
            "id,size,md5Checksum,mimeType,modifiedTime"
          )}`;

          const initBody = {
            appProperties: existing
              ? overwriteProps(nextProps, existing.appProperties)
              : nextProps,
            mimeType: meta.contentType,
            name: basename(key),
          };

          const res = await fetch(
            existingId === undefined
              ? `${RESUMABLE_INITIATE_URL}${fields}`
              : `${resumableUpdateUrl(existingId)}${fields}`,
            {
              body: JSON.stringify(
                existingId === undefined
                  ? { ...initBody, parents: [rootFolderId] }
                  : initBody
              ),
              headers: {
                Authorization: `Bearer ${token}`,
                "Content-Type": "application/json; charset=UTF-8",
                "X-Upload-Content-Type": meta.contentType,
              },
              method: existingId === undefined ? "POST" : "PATCH",
            }
          );

          if (!res.ok) {
            throw await initiationError(res);
          }

          const uri =
            res.headers.get("location") ?? res.headers.get("Location");

          if (!uri) {
            throw new FilesError(
              "Provider",
              "google-drive: resumable session response missing Location header"
            );
          }

          const trustedUri = trustedHttpsSessionUrl(
            uri,
            "google-drive resumable session URL",
            ["googleapis.com"]
          );

          return {
            session: { key, provider: PROVIDER, uri: trustedUri },
            uri: trustedUri,
          };
        },
        async parseResult(res) {
          // SAFETY: `Response#json()` is untyped; Drive's resumable finalize
          // response is a `files` resource restricted to the `fields` requested
          // at initiation, and every field is read optional-guarded.
          const data = (await res.json()) as ResumableUploadResult;

          return {
            contentType: data.mimeType ?? contentType,
            ...(data.md5Checksum && { etag: data.md5Checksum }),
            key,
            ...(data.modifiedTime && {
              lastModified: new Date(data.modifiedTime).getTime(),
            }),
            size: Number(data.size ?? total),
          };
        },
        partSize:
          resumableChunkSize(resumableOpts.multipart) ?? 8 * 1024 * 1024,
        resume(session: ResumableUploadSession): string {
          if (session.provider !== PROVIDER) {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on a google-drive adapter.`
            );
          }

          if (session.key !== key) {
            throw new FilesError(
              "Invalid",
              "Resume token does not match this upload's key."
            );
          }

          return trustedHttpsSessionUrl(
            session.uri,
            "google-drive resumable session URL",
            ["googleapis.com"]
          );
        },
        wrapErr: mapDriveError,
      });
    };

  return {
    capabilities: {
      // Not declared: Drive serves no Cache-Control from file metadata, so a
      // stored value would be dropped silently. The wrapper refuses
      // `cacheControl` before any Drive call instead.
      delimiter: "any",
      metadata: true,
      // Under `publicByDefault`, `url(key)` returns a permanent
      // `uc?export=download` link behind an `anyone, reader` grant.
      publicUrl: publicByDefault,
      rangeRead: true,
      // `copy()` is a server-side `files.copy`.
      serverSideCopy: true,
      // `signedUploadUrl()` mints a Drive resumable upload session, which
      // enforces no size limit (`maxSize` throws). A `contentType` is bound at
      // initiation (`X-Upload-Content-Type` sets the file's MIME type). It
      // needs an auth handle to mint the session's access token, so it
      // refuses on an adapter built from a pre-built `client`.
      signedUpload: {
        contentType: true,
        maxSize: false,
        supported: authForTokens !== undefined,
      },
      // Drive has no signed-URL primitive: `url()` throws unless the adapter
      // was built with `publicByDefault`, and even then returns a permanent
      // link.
      signedUrl: { supported: false },
    },
    async copy(from, to, operationOpts) {
      assertAppPropertiesFit({ [KEY_PROP]: to });
      const signal = operationOpts?.signal;

      try {
        // Verified: copying a stale cached id would resurrect a trashed
        // file's bytes under `to`.
        await withFileId(
          from,
          signal,
          async (fromId) => {
            // Drive copies always create a new file; capture the id currently
            // holding `to` so overwrite semantics hold (the stale file would
            // otherwise duplicate the key and wedge later reads with a
            // Conflict).
            const clobberedId = await lookupFileId(to, signal);

            const copied = await driveClient.files.copy(
              {
                ...sharedDriveParams,
                fields: "id",
                fileId: fromId,
                requestBody: {
                  appProperties: { [KEY_PROP]: to },
                  name: basename(to),
                  parents: [rootFolderId],
                },
              },
              signalOpts(signal)
            );

            const newId = copied.data.id;

            if (clobberedId && clobberedId !== newId) {
              try {
                await driveClient.files.delete(
                  { ...sharedDriveParams, fileId: clobberedId },
                  signalOpts(signal)
                );
              } catch (error) {
                // Already gone is fine — the duplicate resolved itself.
                if (mapDriveError(error).code !== "NotFound") {
                  throw error;
                }
              }
            }

            if (newId) {
              fileIdCache.set(to, newId);
            }
          },
          { verify: true }
        );
      } catch (error) {
        throw mapDriveError(error);
      }
    },
    async delete(key, operationOpts) {
      const signal = operationOpts?.signal;

      try {
        // Verified: deleting a stale cached id — a file someone trashed and
        // then replaced under the same key — would purge the trashed copy
        // and leave the live file behind.
        await withFileId(
          key,
          signal,
          async (fileId) => {
            await driveClient.files.delete(
              { ...sharedDriveParams, fileId },
              signalOpts(signal)
            );
          },
          { verify: true }
        );
      } catch (error) {
        const mapped = mapDriveError(error);

        // Idempotent: a missing file is not an error on delete.
        if (mapped.code !== "NotFound") {
          throw mapped;
        }
      } finally {
        fileIdCache.delete(key);
      }
    },
    async download(key, downloadOpts) {
      const signal = downloadOpts?.signal;
      const range = downloadOpts?.range;
      // Drive's alt=media download honors a Range header and replies 206.
      const rangeHeaders = range && { headers: rangeRequestHeaders(range) };

      const metaGet = (fileId: string) =>
        driveClient.files.get(
          { ...sharedDriveParams, fields: GET_FIELDS, fileId },
          signalOpts(signal)
        );

      try {
        if (downloadOpts?.as === "stream") {
          return await withFileId(key, signal, async (fileId) => {
            const [metaRes, mediaRes] = await Promise.all([
              metaGet(fileId),
              driveClient.files.get(
                { ...sharedDriveParams, alt: "media", fileId },
                {
                  responseType: "stream",
                  ...(signal && { signal }),
                  ...rangeHeaders,
                }
              ),
            ]);

            // SAFETY: with `alt: "media"` + `responseType: "stream"` gaxios
            // resolves `data` with a Node Readable of the file's bytes, not
            // the `Schema$File` the generated types declare.
            const node = mediaRes.data as Readable;

            if (metaRes.data.trashed) {
              node.destroy();
              assertNotTrashed(metaRes.data, key);
            }

            if (range) {
              try {
                assertRangeHonored(mediaRes.status, PROVIDER);
              } catch (error) {
                // Don't leave the whole object's transfer open behind it.
                node.destroy();
                throw error;
              }
            }

            const m = fileToMeta(metaRes.data);

            return createStoredFile(
              { key, ...m, ...(range && { size: rangedSize(m.size, range) }) },
              {
                factory: () => toWebStream(node),
                kind: "stream",
              }
            );
          });
        }

        return await withFileId(key, signal, async (fileId) => {
          const [metaRes, mediaRes] = await Promise.all([
            metaGet(fileId),
            driveClient.files.get(
              { ...sharedDriveParams, alt: "media", fileId },
              {
                responseType: "arraybuffer",
                ...(signal && { signal }),
                ...rangeHeaders,
              }
            ),
          ]);

          assertNotTrashed(metaRes.data, key);

          if (range) {
            assertRangeHonored(mediaRes.status, PROVIDER);
          }

          const m = fileToMeta(metaRes.data);
          // SAFETY: with `alt: "media"` + `responseType: "arraybuffer"` gaxios
          // resolves `data` with the file's bytes, not the `Schema$File` the
          // generated types declare; `toUint8` checks the shape at runtime.
          const payload = mediaRes.data as DriveMediaPayload;
          const bytes = toUint8(payload);

          return createStoredFile(
            { key, ...m, size: bytes.byteLength },
            { data: bytes, kind: "buffer" }
          );
        });
      } catch (error) {
        throw mapDriveError(error);
      }
    },
    exists(key, operationOpts) {
      const signal = operationOpts?.signal;

      return existsByProbe(
        () =>
          withFileId(key, signal, (fileId) =>
            assertLiveFileId(key, fileId, signal)
          ),
        mapDriveError
      );
    },
    async head(key, operationOpts) {
      const signal = operationOpts?.signal;

      try {
        return await withFileId(key, signal, async (fileId) => {
          const res = await driveClient.files.get(
            { ...sharedDriveParams, fields: GET_FIELDS, fileId },
            signalOpts(signal)
          );

          assertNotTrashed(res.data, key);

          return { key, ...fileToMeta(res.data) };
        });
      } catch (error) {
        throw mapDriveError(error);
      }
    },
    async list(options): Promise<ListResult> {
      try {
        const q = `'${escapeQueryValue(rootFolderId)}' in parents and trashed=false`;

        const toItem = (f: drive_v3.Schema$File, fsdkKey: string): FileInfo => {
          if (f.id) {
            fileIdCache.set(fsdkKey, f.id);
          }

          return { key: fsdkKey, ...fileToMeta(f) };
        };

        const keyOf = (f: drive_v3.Schema$File): string | undefined =>
          f.appProperties?.[KEY_PROP];

        // Drive stores every object flat under rootFolderId, keyed by the
        // fsdkKey appProperty (the Drive `name` is just the leaf). It can't
        // sort/group by appProperty, so gather all keys and synthesize the
        // common prefixes in memory, like the fs adapter. Nested so the flat
        // `list` stays simple.
        const listFolded = async (delimiter: string): Promise<ListResult> => {
          const fileByKey = new Map<string, drive_v3.Schema$File>();
          let pageToken: string | undefined;

          do {
            // eslint-disable-next-line no-await-in-loop -- pagination: each page uses the pageToken from the previous response
            const res = await driveClient.files.list(
              {
                ...sharedDriveParams,
                fields: `nextPageToken, files(${FILE_FIELDS})`,
                ...(pageToken && { pageToken }),
                q,
              },
              signalOpts(options?.signal)
            );

            for (const f of res.data.files ?? []) {
              const key = keyOf(f);

              if (key) {
                fileByKey.set(key, f);
              }
            }

            pageToken = res.data.nextPageToken ?? undefined;
          } while (pageToken);

          const sortedKeys = [...fileByKey.keys()].toSorted(compareKeys);

          const page = paginateHierarchy(sortedKeys, {
            delimiter,
            ...(options?.limit !== undefined && { limit: options.limit }),
            ...(options?.prefix !== undefined && { prefix: options.prefix }),
            ...(options?.cursor !== undefined && { cursor: options.cursor }),
          });

          // SAFETY: `page.items` is a subset of `sortedKeys`, which are exactly
          // `fileByKey`'s keys, so every lookup hits.
          return {
            items: page.items.map((key) =>
              toItem(fileByKey.get(key) as drive_v3.Schema$File, key)
            ),
            ...(page.cursor && { cursor: page.cursor }),
            ...(page.prefixes.length && { prefixes: page.prefixes }),
          };
        };

        if (options?.delimiter) {
          return await listFolded(options.delimiter);
        }

        const res = await driveClient.files.list(
          {
            ...sharedDriveParams,
            fields: `nextPageToken, files(${FILE_FIELDS})`,
            // A per-page cap, so a larger request is clamped to what Drive
            // accepts rather than refused.
            ...(options?.limit !== undefined && {
              pageSize: Math.min(options.limit, MAX_LIST_PAGE_SIZE),
            }),
            ...(options?.cursor && { pageToken: options.cursor }),
            q,
          },
          signalOpts(options?.signal)
        );

        const driveFiles = res.data.files ?? [];
        const items: FileInfo[] = [];

        for (const f of driveFiles) {
          const fsdkKey = keyOf(f);

          if (
            !fsdkKey ||
            (options?.prefix && !fsdkKey.startsWith(options.prefix))
          ) {
            continue;
          }

          items.push(toItem(f, fsdkKey));
        }

        const cursor = res.data.nextPageToken ?? undefined;

        return { items, ...(cursor && { cursor }) };
      } catch (error) {
        throw mapDriveError(error);
      }
    },
    name: PROVIDER,
    raw: driveClient,
    ...(authForTokens !== undefined && {
      resumableUpload: resumableUploadWith(authForTokens),
    }),
    rootFolderId,
    async signedUploadUrl(key, signOpts): Promise<SignedUpload> {
      if (signOpts.maxSize !== undefined || signOpts.minSize !== undefined) {
        throw new FilesError(
          "Unsupported",
          "google-drive: `maxSize` and `minSize` are not supported for signed upload URLs. Drive resumable upload sessions do not enforce a server-side content-length-range policy; enforce size limits at your application gateway / proxy before issuing the session URL."
        );
      }

      if (!authForTokens) {
        throw new FilesError(
          "Unsupported",
          "google-drive: signedUploadUrl() requires `credentials`, `keyFilename`, or `oauth` — not the pre-built `client` escape hatch."
        );
      }

      const nextProps = { [KEY_PROP]: key };
      assertAppPropertiesFit(nextProps);
      let token: string | null | undefined;

      try {
        const tokenResp = await authForTokens.getAccessToken();
        token = isString(tokenResp) ? tokenResp : tokenResp?.token;
      } catch (error) {
        throw mapDriveError(error);
      }

      if (!token) {
        throw new FilesError(
          "Provider",
          "google-drive: failed to mint access token for resumable upload session"
        );
      }

      const headers: Record<string, string> = {};
      headers.Authorization = `Bearer ${token}`;
      headers["Content-Type"] = "application/json; charset=UTF-8";

      if (signOpts.contentType) {
        headers["X-Upload-Content-Type"] = signOpts.contentType;
      }

      const existing = await lookupFile(key, signOpts.signal);
      const existingId = existing?.id;

      // Drive merges appProperties on update, so an overwrite must clear the
      // previous upload's content type / metadata (and any legacy
      // `fsdkCacheControl`) — otherwise head() keeps reporting the old ones.
      const initBody = {
        appProperties: existing
          ? overwriteProps(nextProps, existing.appProperties)
          : nextProps,
        name: basename(key),
        ...(existingId === undefined && { parents: [rootFolderId] }),
      };

      let res: Response;

      try {
        res = await fetch(
          existingId === undefined
            ? RESUMABLE_INITIATE_URL
            : resumableUpdateUrl(existingId),
          {
            body: JSON.stringify(initBody),
            headers,
            method: existingId === undefined ? "POST" : "PATCH",
            ...(signOpts.signal && { signal: signOpts.signal }),
          }
        );
      } catch (error) {
        throw mapDriveError(error);
      }

      if (!res.ok) {
        throw await initiationError(res);
      }

      const sessionUrl =
        res.headers.get("location") ?? res.headers.get("Location");

      if (!sessionUrl) {
        throw new FilesError(
          "Provider",
          "google-drive: resumable session response missing Location header"
        );
      }

      return {
        method: "PUT",
        url: sessionUrl,
        ...(signOpts.contentType && {
          headers: { "Content-Type": signOpts.contentType },
        }),
      };
    },
    async upload(key, body, options): Promise<UploadResult> {
      assertNoReservedMetadata(options?.metadata);

      try {
        const normalized = await normalizeBody(body, options?.contentType);

        const appProperties = {
          [KEY_PROP]: key,
          [CONTENT_TYPE_PROP]: normalized.contentType,
          ...options?.metadata,
        };

        assertAppPropertiesFit(appProperties);
        // Drive has no unique-name constraint, so an unconditional create
        // would strand a duplicate per overwrite and wedge every later read
        // on that key with a Conflict. Look the key up fresh and update the
        // existing file in place (`parents` is create-only).
        const existing = await lookupFile(key, options?.signal);

        let res: DriveWriteResponse;

        try {
          res = await writeFile(
            key,
            normalized,
            appProperties,
            existing,
            options
          );
        } catch (error) {
          // The file was deleted between the lookup and the write, so it has to
          // be created instead. A stream is already spent and can't be resent.
          if (
            existing === undefined ||
            body instanceof ReadableStream ||
            mapDriveError(error).code !== "NotFound"
          ) {
            throw error;
          }

          res = await writeFile(
            key,
            await normalizeBody(body, options?.contentType),
            appProperties,
            await lookupFile(key, options?.signal),
            options
          );
        }

        const { data } = res;
        const fileId = data.id;

        if (fileId) {
          fileIdCache.set(key, fileId);
        }

        if (publicByDefault && fileId) {
          await grantPublicRead(fileId, options?.signal);
        }

        return {
          contentType: normalized.contentType,
          ...(data.md5Checksum && { etag: data.md5Checksum }),
          key,
          ...(data.modifiedTime && {
            lastModified: new Date(data.modifiedTime).getTime(),
          }),
          size: normalized.contentLength ?? Number(data.size ?? 0),
        };
      } catch (error) {
        throw mapDriveError(error);
      }
    },
    async url(key, urlOpts) {
      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "google-drive: `responseContentDisposition` is not supported. Drive's webContentLink has no Content-Disposition override."
        );
      }

      if (!publicByDefault) {
        throw new FilesError(
          "Unsupported",
          "google-drive: url() requires the adapter to be constructed with `publicByDefault: true`. Drive has no signed URL primitive — use download() for private files."
        );
      }

      const signal = urlOpts?.signal;

      try {
        // Verified: a stale cached id would hand out a link to a trashed
        // file while the key lives on under a new one.
        return await withFileId(
          key,
          signal,
          async (fileId) => {
            // upload() grants the permission as the bytes land, but a key
            // written any other way — copy(), a resumable upload, a client
            // upload through signedUploadUrl() — has none yet, so grant it
            // before handing out a link that would otherwise ask for a Google
            // sign-in.
            await grantPublicRead(fileId, signal);

            return `https://drive.google.com/uc?export=download&id=${fileId}`;
          },
          { verify: true }
        );
      } catch (error) {
        throw mapDriveError(error);
      }
    },
  };
};
