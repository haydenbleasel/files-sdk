import { UTApi, UTFile } from "uploadthing/server";

import type {
  Adapter,
  Body,
  FileInfo,
  ListResult,
  SignedUpload,
  UploadResult,
} from "../index.js";
import {
  assertResponseRangeHonored,
  DEFAULT_URL_EXPIRES_IN,
  deleteManyWithFallback,
  existsByProbe,
  rangeRequestHeaders,
  assertRangeSatisfiable,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import type { FilesErrorCode } from "../internal/errors.js";
import { isFunction, isNumber, isObject, isString } from "../internal/is.js";
import { isJsonArray, isJsonObject } from "../internal/json.js";
import type { JsonValue } from "../internal/json.js";
import { statusError } from "../internal/resumable-offset-http.js";
import { createStoredFile } from "../internal/stored-file.js";

export interface UploadThingAdapterOptions {
  /**
   * UploadThing token. Falls back to `process.env.UPLOADTHING_TOKEN`.
   *
   * Tokens are base64-encoded JSON of the form
   * `{ apiKey, appId, regions: string[] }` — the adapter decodes them at
   * construction time so it can compute the public CDN host
   * (`{appId}.ufs.sh`) and sign UFS presigned PUT URLs without an API
   * round-trip. A token that doesn't decode to that shape throws
   * immediately rather than failing later on the first call.
   */
  token?: string;
  /**
   * ACL applied to uploads. Drives both the upload-time ACL and `url()`
   * behavior — `"public-read"` returns the permanent CDN URL, `"private"`
   * mints a short-lived signed URL via `generateSignedURL`. Defaults to
   * `"public-read"`, which matches UploadThing's most common use case.
   *
   * Fixed at construction so a single `Files` instance is unambiguously
   * one or the other. If you need both, instantiate two adapters.
   */
  acl?: "public-read" | "private";
  /**
   * UploadThing file-router slug. Required only by `signedUploadUrl()`,
   * which embeds it as `x-ut-slug` on the ingest URL — UploadThing
   * validates the upload against the route's config (allowed file
   * types/sizes). Server-side `upload()` does not need it.
   */
  slug?: string;
  /**
   * Default expiry (seconds) for signed download URLs and for `url()`
   * when `acl` is `"private"`. UploadThing caps signed URLs at 7 days.
   * Defaults to 3600 (1 hour).
   */
  defaultUrlExpiresIn?: number;
  /**
   * Timeout in milliseconds for the HEAD/GET fallbacks that `head()` and
   * `download()` issue against the file URL. A hung CDN response would otherwise leak a fetch that
   * never resolves. Defaults to 300_000 (5 minutes). Pass `0` to
   * disable.
   */
  downloadTimeoutMs?: number;
  /**
   * Override the region alias used to construct the ingest URL for
   * `signedUploadUrl()`. Defaults to the first region in the decoded
   * token, or `"sea1"` if none is present.
   */
  region?: string;
}

const DEFAULT_DOWNLOAD_TIMEOUT_MS = 300_000;

// `UTApi.generateSignedURL` throws for an `expiresIn` above 7 days.
const SIGNED_URL_MAX_EXPIRES_IN = 604_800;

/**
 * Reject an expiry past UploadThing's 7-day cap up front. The SDK's own
 * refusal is a plain `Error`, which would map to a retryable `Provider` —
 * retrying a request that can never be signed.
 */
const assertSignedUrlExpiresIn = (expiresIn: number): void => {
  if (expiresIn > SIGNED_URL_MAX_EXPIRES_IN) {
    throw new FilesError(
      "Invalid",
      `uploadthing: signed URLs must expire within ${SIGNED_URL_MAX_EXPIRES_IN} seconds (7 days), UploadThing's limit; got expiresIn ${expiresIn}.`
    );
  }
};

const DEFAULT_REGION = "sea1";
const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const ACL_PUBLIC_READ = "public-read" as const;

const withTimeoutSignal = (
  signal: AbortSignal | undefined,
  timeoutMs: number
): AbortSignal | undefined => {
  if (timeoutMs <= 0) {
    return signal;
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs);

  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
};

const fetchWithTimeout = (
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> => {
  const signal = withTimeoutSignal(init?.signal ?? undefined, timeoutMs);

  return signal ? fetch(url, { ...init, signal }) : fetch(url, init);
};

export type UploadThingClient = UTApi;

export type UploadThingAdapter = Adapter<UploadThingClient>;

interface DecodedToken {
  apiKey: string;
  appId: string;
  regions?: string[];
}

const decodeToken = (token: string): DecodedToken => {
  let json: string;

  try {
    // Browser-safe base64 decode; works in Node 16+ and Workers. Older Node
    // has no `atob`, so fall back to its `Buffer` global there.
    json = isFunction(globalThis.atob)
      ? globalThis.atob(token)
      : Buffer.from(token, "base64").toString("utf-8");
  } catch (error) {
    throw new FilesError(
      "Invalid",
      "uploadthing: UPLOADTHING_TOKEN is not valid base64",
      error
    );
  }

  let parsed: JsonValue;

  try {
    parsed = JSON.parse(json);
  } catch (error) {
    throw new FilesError(
      "Invalid",
      "uploadthing: UPLOADTHING_TOKEN does not decode to JSON",
      error
    );
  }

  if (
    !isJsonObject(parsed) ||
    !isString(parsed.apiKey) ||
    !isString(parsed.appId)
  ) {
    throw new FilesError(
      "Invalid",
      "uploadthing: UPLOADTHING_TOKEN missing apiKey or appId"
    );
  }

  return {
    apiKey: parsed.apiKey,
    appId: parsed.appId,
    ...(isJsonArray(parsed.regions) && {
      regions: parsed.regions.filter(isString),
    }),
  };
};

const sizeOf = (body: Body): number | undefined => {
  if (isString(body)) {
    return new TextEncoder().encode(body).byteLength;
  }

  if (body instanceof Uint8Array) {
    return body.byteLength;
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

const bodyToBlob = async (
  body: Body,
  contentType: string | undefined
): Promise<Blob> => {
  const type = contentType ?? DEFAULT_CONTENT_TYPE;

  if (body instanceof Blob) {
    return contentType && body.type !== contentType
      ? new Blob([body], { type })
      : body;
  }

  if (isString(body)) {
    return new Blob([body], { type });
  }

  if (body instanceof Uint8Array) {
    // SAFETY: `BlobPart` pins the view to `ArrayBuffer` backing (TS 5.7
    // widened typed arrays to `ArrayBufferLike`); a `Body` view is the
    // caller's plain upload bytes, which the SDK documents as never shared.
    return new Blob([body as BlobPart], { type });
  }

  if (body instanceof ArrayBuffer) {
    return new Blob([body], { type });
  }

  if (ArrayBuffer.isView(body)) {
    // Copy the view's bytes into a fresh Uint8Array so we don't accidentally
    // include unrelated bytes from the underlying ArrayBuffer.
    const bytes = new Uint8Array(
      body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength)
    );

    // SAFETY: `slice` preserves the backing kind and a `Body` view is plain
    // (never shared) memory, so the copy satisfies `BlobPart`.
    return new Blob([bytes as BlobPart], { type });
  }

  // ReadableStream — drain into a single buffer. UploadThing's uploadFiles
  // requires a Blob, so streaming uploads aren't possible without buffering.
  const collected = new Uint8Array(await new Response(body).arrayBuffer());

  // SAFETY: `Response#arrayBuffer` always allocates a plain `ArrayBuffer`, so
  // the view over it satisfies `BlobPart`.
  return new Blob([collected as BlobPart], { type });
};

const basename = (key: string): string => {
  const idx = key.lastIndexOf("/");

  return idx === -1 ? key : key.slice(idx + 1);
};

// HTTP status takes precedence over message substrings — the status is the
// stable contract; UploadThingError messages can change between versions.
const classifyUploadThingError = (
  status: number | undefined,
  message: string,
  code: string | undefined
): FilesErrorCode => {
  if (status === 404 || code === "NOT_FOUND" || /not found/iu.test(message)) {
    return "NotFound";
  }

  if (
    // oxlint-disable-next-line sonarjs/expression-complexity -- flat OR of the equivalent 401/403 status + error-code + message signals; splitting hurts readability.
    status === 401 ||
    status === 403 ||
    code === "FORBIDDEN" ||
    code === "UNAUTHORIZED" ||
    /unauthor|forbidden/iu.test(message)
  ) {
    return "Unauthorized";
  }

  if (status === 409 || /already exists|conflict/iu.test(message)) {
    return "Conflict";
  }

  return "Provider";
};

const mapUploadThingError = (cause: unknown): FilesError => {
  if (cause instanceof FilesError) {
    return cause;
  }

  // `UploadThingError` carries `code` + optional HTTP `status`; transport
  // errors may carry only a message. Read each field once its type is known.
  const status =
    isObject(cause) && "status" in cause && isNumber(cause.status)
      ? cause.status
      : undefined;

  const message =
    isObject(cause) && "message" in cause && isString(cause.message)
      ? cause.message
      : undefined;

  const utCode =
    isObject(cause) && "code" in cause && isString(cause.code)
      ? cause.code
      : undefined;

  const code = classifyUploadThingError(status, message ?? "", utCode);

  return new FilesError(code, message ?? `uploadthing error (${code})`, cause);
};

const hex = (bytes: Uint8Array): string => {
  let out = "";

  for (const b of bytes) {
    out += b.toString(16).padStart(2, "0");
  }

  return out;
};

// HMAC-SHA256(url, apiKey) → hex. Uses Web Crypto so the adapter works in
// every modern runtime (Node 20+, Workers, Bun, Deno) without pulling in
// `node:crypto`.
const hmacSha256Hex = async (
  message: string,
  secret: string
): Promise<string> => {
  const enc = new TextEncoder();

  const key = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"]
  );

  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(message));

  return hex(new Uint8Array(sig));
};

// File-key seed for UFS presigned PUTs. UploadThing's own scheme encodes
// the appId via Sqids; we don't strictly need that to be reversible because
// we set `x-ut-custom-id` to the user's key — every subsequent operation
// routes by customId, never by the synthesized fileKey. So a random
// 32-char alphanumeric is sufficient. (If callers want UploadThing-native
// keys, they can use the file-router pattern via `raw`.)
const randomFileKey = (): string => {
  const bytes = new Uint8Array(24);
  crypto.getRandomValues(bytes);
  let out = "";

  const chars =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

  for (const b of bytes) {
    out += chars[b % chars.length];
  }

  return out;
};

export const uploadthing = (
  config: UploadThingAdapterOptions = {}
): UploadThingAdapter => {
  const token = config.token ?? readEnv("UPLOADTHING_TOKEN");

  if (!token) {
    throw new FilesError(
      "Invalid",
      "uploadthing adapter: missing token. Pass `token` or set UPLOADTHING_TOKEN."
    );
  }

  const decoded = decodeToken(token);
  const { apiKey, appId } = decoded;
  const region = config.region ?? decoded.regions?.[0] ?? DEFAULT_REGION;
  const acl = config.acl ?? ACL_PUBLIC_READ;

  const downloadTimeoutMs =
    config.downloadTimeoutMs ?? DEFAULT_DOWNLOAD_TIMEOUT_MS;

  const defaultExpiresIn = config.defaultUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  // `defaultKeyType: "customId"` makes deleteFiles / generateSignedURL /
  // updateACL route by the user's key (passed as customId on upload)
  // instead of UploadThing's auto-generated fileKey.
  const utapi = new UTApi({
    defaultKeyType: "customId",
    token,
  });

  const publicUrl = (key: string): string =>
    `https://${appId}.ufs.sh/f/${encodeURIComponent(key)}`;

  // Mint a private file's signed URL, checking the 7-day cap first.
  const signedUrl = async (key: string, expiresIn: number): Promise<string> => {
    assertSignedUrlExpiresIn(expiresIn);

    try {
      const { ufsUrl } = await utapi.generateSignedURL(key, {
        expiresIn,
        keyType: "customId",
      });

      return ufsUrl;
    } catch (error) {
      throw mapUploadThingError(error);
    }
  };

  // Resolve the URL we'd fetch for a given key, honoring the configured ACL.
  // For public, we synthesize the CDN URL from appId + customId — no API
  // round trip. For private we ask UploadThing for a short-lived signed URL.
  const resolveFetchUrl = (key: string): Promise<string> =>
    acl === ACL_PUBLIC_READ
      ? Promise.resolve(publicUrl(key))
      : signedUrl(key, defaultExpiresIn);

  const headViaFetch = async (
    url: string,
    key: string,
    signal?: AbortSignal
  ): Promise<{
    contentType: string;
    etag: string | undefined;
    lastModified: number | undefined;
    size: number;
  }> => {
    const res = await fetchWithTimeout(
      url,
      { method: "HEAD", ...(signal && { signal }) },
      downloadTimeoutMs
    );

    if (!res.ok) {
      // Standard status buckets: 404 → NotFound, 401/403 → Unauthorized,
      // 409/412 → Conflict, anything else → Provider.
      throw statusError(
        res.status,
        `uploadthing: head failed for ${key}`,
        res.statusText || undefined
      );
    }

    const lengthHeader = res.headers.get("content-length");
    const lastModifiedHeader = res.headers.get("last-modified");

    return {
      contentType: res.headers.get("content-type") ?? DEFAULT_CONTENT_TYPE,
      etag: res.headers.get("etag") ?? undefined,
      lastModified: lastModifiedHeader
        ? Date.parse(lastModifiedHeader) || undefined
        : undefined,
      size: lengthHeader ? Number(lengthHeader) : 0,
    };
  };

  const adapter: UploadThingAdapter = {
    capabilities: {
      // Public-read files' `url()` is their permanent CDN URL.
      publicUrl: acl === ACL_PUBLIC_READ,
      rangeRead: true,
      // No server-side copy — `copy()` downloads then re-uploads (buffered).
      serverSideCopy: false,
      // `signedUploadUrl()` signs a UFS ingest URL in both ACL modes, binding
      // the content type (`x-ut-file-type`) into the HMAC. UFS exposes no
      // content-length-range policy, so `maxSize` throws.
      signedUpload: { contentType: true, maxSize: false, supported: true },
      // `url()` mints a `generateSignedURL` for private files, capped at 7 days
      // by the SDK; neither URL carries a Content-Disposition override (`url()`
      // throws on one). Public-read returns the permanent CDN URL, so it isn't
      // a signed URL and an explicit `expiresIn` is refused by the core gate.
      // (The `files-sdk/api` gateway presigns uploads on `signedUpload`, so
      // public-read still hands out direct ingest URLs.)
      signedUrl:
        acl === ACL_PUBLIC_READ
          ? { supported: false }
          : {
              disposition: false,
              expiry: "exact",
              maxExpiresIn: SIGNED_URL_MAX_EXPIRES_IN,
              supported: true,
            },
    },
    async copy(from, to, opts) {
      // UploadThing has no server-side copy, so this downloads and
      // re-uploads. Note the re-upload **buffers the whole object**:
      // `uploadFiles` needs a Blob, so `bodyToBlob` drains the stream into
      // memory — a multi-GB copy will exhaust serverless memory limits.
      // Source and destination are not atomic; concurrent mutations to
      // `from` between the get and put are not detected. This call costs
      // both an egress download and an ingest upload — for large files,
      // prefer doing the copy at the application layer with a different
      // storage strategy.
      const src = await adapter.download(from, {
        as: "stream",
        signal: opts?.signal,
      });

      await adapter.upload(to, src.stream(), {
        ...(src.type && { contentType: src.type }),
        signal: opts?.signal,
      });
    },
    async delete(key) {
      try {
        // UploadThing's deleteFiles is idempotent — `success: true` is
        // returned whether or not the file existed.
        await utapi.deleteFiles(key);
      } catch (error) {
        throw mapUploadThingError(error);
      }
    },
    async deleteMany(keys, deleteOpts) {
      if (keys.length === 0) {
        return { results: [] };
      }

      if (deleteOpts?.stopOnError) {
        return deleteManyWithFallback(
          keys,
          (key) => adapter.delete(key),
          deleteOpts,
          mapUploadThingError
        );
      }

      try {
        // No documented per-request key cap, so send the whole list in one
        // call. `deleteFiles` reports only whole-request failure, not per-key,
        // so on error the mapped error is attributed to every key.
        await utapi.deleteFiles(keys);

        return { results: [...keys] };
      } catch (error) {
        const mapped = mapUploadThingError(error);

        return {
          errors: keys.map((key) => ({ error: mapped, key })),
          results: [],
        };
      }
    },
    async download(key, downloadOpts) {
      const url = await resolveFetchUrl(key);
      const range = downloadOpts?.range;
      let res: Response;

      try {
        res = await fetchWithTimeout(
          url,
          {
            ...(downloadOpts?.signal && { signal: downloadOpts.signal }),
            ...(range && { headers: rangeRequestHeaders(range) }),
          },
          downloadTimeoutMs
        );
      } catch (error) {
        throw mapUploadThingError(error);
      }

      assertRangeSatisfiable(res.status, "uploadthing");

      if (!res.ok) {
        throw statusError(
          res.status,
          `uploadthing: download failed for ${key}`,
          res.statusText || undefined
        );
      }

      if (range) {
        // 206 means the CDN honored the slice; a 200 here would be the whole
        // object masquerading as a range.
        await assertResponseRangeHonored(res, "uploadthing");
      }

      // On a 206 the content-length header is the slice length, so the stream
      // path's size below is already correct for ranged reads.
      const lengthHeader = res.headers.get("content-length");
      const lastModifiedHeader = res.headers.get("last-modified");

      const meta = {
        contentType: res.headers.get("content-type") ?? DEFAULT_CONTENT_TYPE,
        etag: res.headers.get("etag") ?? undefined,
        key,
        lastModified: lastModifiedHeader
          ? Date.parse(lastModifiedHeader) || undefined
          : undefined,
        size: lengthHeader ? Number(lengthHeader) : 0,
      };

      if (downloadOpts?.as === "stream" && res.body) {
        const stream = res.body;

        return createStoredFile(meta, {
          factory: () => stream,
          kind: "stream",
        });
      }

      const bytes = new Uint8Array(await res.arrayBuffer());

      return createStoredFile(
        { ...meta, size: bytes.byteLength },
        { data: bytes, kind: "buffer" }
      );
    },
    exists(key, opts) {
      return existsByProbe(async () => {
        const url = await resolveFetchUrl(key);
        await headViaFetch(url, key, opts?.signal);
      }, mapUploadThingError);
    },
    async head(key, opts) {
      const url = await resolveFetchUrl(key);
      let info: Awaited<ReturnType<typeof headViaFetch>>;

      try {
        info = await headViaFetch(url, key, opts?.signal);
      } catch (error) {
        throw mapUploadThingError(error);
      }

      return {
        contentType: info.contentType,
        etag: info.etag,
        key,
        lastModified: info.lastModified,
        size: info.size,
      };
    },
    async list(options): Promise<ListResult> {
      const limit = options?.limit;
      const offset = options?.cursor ? Number(options.cursor) : 0;
      let result: Awaited<ReturnType<typeof utapi.listFiles>>;

      try {
        result = await utapi.listFiles({
          ...(limit !== undefined && { limit }),
          offset,
        });
      } catch (error) {
        throw mapUploadThingError(error);
      }

      // UploadThing's listFiles has no server-side prefix filter. Apply
      // the prefix client-side over the returned page if the caller asked
      // for one — note that this filters within a page, not across the
      // whole bucket, so a too-narrow prefix on a non-prefix-clustered
      // store will under-return. Document this limitation in the README.
      //
      // listFiles also returns files that aren't readable objects: ones
      // still uploading, failed, or pending deletion. Only `Uploaded` files
      // are listed. Both filters apply after paging, so the cursor still
      // counts every row the server returned.
      const prefix = options?.prefix;

      const filtered = result.files.filter(
        (f) =>
          f.status === "Uploaded" &&
          (!prefix || (f.customId ?? f.key).startsWith(prefix))
      );

      const items: FileInfo[] = filtered.map((f) => ({
        contentType: DEFAULT_CONTENT_TYPE,
        // We always uploaded with customId = user key, so customId is the
        // canonical identifier. Fall back to the UploadThing key if a file
        // was uploaded out-of-band without a customId.
        key: f.customId ?? f.key,
        lastModified: f.uploadedAt,
        size: f.size,
      }));

      return {
        cursor: result.hasMore
          ? String(offset + result.files.length)
          : undefined,
        items,
      };
    },
    name: "uploadthing",
    raw: utapi,
    async signedUploadUrl(key, options): Promise<SignedUpload> {
      // Construct a UFS ingest URL the client PUTs to directly. The query
      // params encode the upload's contract (size cap, content type, ACL)
      // and the signature is HMAC-SHA256 over the URL signed with the
      // UploadThing API key — see
      // https://docs.uploadthing.com/uploading-files for the wire format.
      //
      // UploadThing's UFS presigned PUT flow has no SDK-visible
      // content-length-range policy equivalent. Refuse policy-backed size
      // caps rather than returning a URL whose limit is only advisory.
      if (options.maxSize !== undefined) {
        throw new FilesError(
          "Unsupported",
          "uploadthing: `maxSize` is not supported for signed upload URLs. UploadThing UFS presigned PUT URLs do not expose a server-enforced content-length-range policy; enforce the limit through your application gateway or omit `maxSize` and accept the unbounded PUT."
        );
      }

      // `minSize: 0` (no minimum) holds trivially; a positive floor has no
      // UFS equivalent, so fail closed like `maxSize`.
      if (options.minSize !== undefined && options.minSize > 0) {
        throw new FilesError(
          "Unsupported",
          "uploadthing: `minSize` is not supported for signed upload URLs. UploadThing UFS presigned PUT URLs have no minimum-size constraint; pass `minSize: 0` or omit it, and reject small uploads at your application gateway."
        );
      }

      const fileKey = randomFileKey();

      const url = new URL(
        `https://${region}.ingest.uploadthing.com/${fileKey}`
      );

      url.searchParams.set(
        "expires",
        String(Date.now() + options.expiresIn * 1000)
      );
      url.searchParams.set("x-ut-identifier", appId);
      url.searchParams.set("x-ut-file-name", basename(key));

      if (config.slug) {
        url.searchParams.set("x-ut-slug", config.slug);
      }

      if (options.contentType) {
        url.searchParams.set("x-ut-file-type", options.contentType);
      }

      url.searchParams.set("x-ut-custom-id", key);
      url.searchParams.set("x-ut-acl", acl);
      const signature = `hmac-sha256=${await hmacSha256Hex(url.toString(), apiKey)}`;
      url.searchParams.set("signature", signature);

      return {
        method: "PUT",
        url: url.toString(),
      };
    },
    async upload(key, body, options): Promise<UploadResult> {
      // A Blob/File carries its own type, as in every other adapter. `UTFile`
      // doesn't inherit it from its parts: left unset it guesses from the file
      // name and falls back to octet-stream.
      const contentType =
        options?.contentType ??
        ((body instanceof Blob && body.type) || undefined);

      const blob = await bodyToBlob(body, contentType);

      const file = new UTFile([blob], basename(key), {
        customId: key,
        ...(contentType && { type: contentType }),
      });

      // Deliberately call the single-file overload (not the array one) so
      // the inferred return type is `UploadFileResult`, not
      // `UploadFileResult[]` — TypeScript otherwise picks the last
      // overload via `ReturnType<typeof utapi.uploadFiles>`.
      let result;

      try {
        result = await utapi.uploadFiles(file, {
          acl,
          ...(options?.signal && { signal: options.signal }),
        });
      } catch (error) {
        throw mapUploadThingError(error);
      }

      if (result.error) {
        throw mapUploadThingError(result.error);
      }

      const { data } = result;
      // Prefer the locally-known size when available — saves us from
      // trusting an unverified value back from the API for known-size
      // bodies. Stream uploads were already buffered in bodyToBlob, so
      // sizeOf() finds them too.
      const localSize = sizeOf(body);

      return {
        contentType: data.type || contentType || DEFAULT_CONTENT_TYPE,
        etag: data.fileHash,
        key,
        lastModified: data.lastModified ?? Date.now(),
        size: localSize ?? data.size,
      };
    },
    async url(key, urlOpts): Promise<string> {
      // UploadThing's CDN has no Content-Disposition override, so a public
      // URL can't carry the security knob that forces a download for
      // user-uploaded HTML/SVG. Throw rather than silently dropping the
      // override — same shape as the Vercel Blob adapter.
      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "uploadthing: `responseContentDisposition` is not supported. UploadThing has no override for the Content-Disposition header on signed or CDN URLs."
        );
      }

      if (acl === ACL_PUBLIC_READ) {
        return publicUrl(key);
      }

      return await signedUrl(key, urlOpts?.expiresIn ?? defaultExpiresIn);
    },
  };

  return adapter;
};
