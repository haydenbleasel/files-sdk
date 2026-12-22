import { Buffer } from "node:buffer";

import { v2 as cloudinary } from "cloudinary";
import type { UploadApiOptions, UploadApiResponse } from "cloudinary";

import type {
  Adapter,
  Body,
  ByteRange,
  FileInfo,
  ListOptions,
  ListResult,
  OffsetResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  SignUploadOptions,
  SignedUpload,
  UploadOptions,
  UploadResult,
  UrlOptions,
} from "../index.js";
import {
  assertResponseRangeHonored,
  collectStream,
  DEFAULT_URL_EXPIRES_IN,
  existsByProbe,
  makeErrorMapper,
  normalizeBody,
  rangeRequestHeaders,
  assertRangeSatisfiable,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isFunction, isNumber, isObject, isString } from "../internal/is.js";
import { isJsonObject } from "../internal/json.js";
import type { JsonValue } from "../internal/json.js";
import { statusError } from "../internal/resumable-offset-http.js";
import { createStoredFile } from "../internal/stored-file.js";
import { compareKeys, paginateHierarchy } from "../internal/walk-paginate.js";

export type CloudinaryResourceType = "image" | "video" | "raw";

export type CloudinaryDeliveryType = "upload" | "private" | "authenticated";

export interface CloudinaryAdapterOptions {
  /**
   * Cloudinary cloud name. Falls back to `CLOUDINARY_CLOUD_NAME` or to the
   * `cloud_name` parsed out of `CLOUDINARY_URL`.
   */
  cloudName?: string;
  /**
   * Cloudinary API key. Falls back to `CLOUDINARY_API_KEY` or the value parsed
   * out of `CLOUDINARY_URL`.
   */
  apiKey?: string;
  /**
   * Cloudinary API secret. Falls back to `CLOUDINARY_API_SECRET` or the value
   * parsed out of `CLOUDINARY_URL`. Required for `signedUploadUrl()` and for
   * private/authenticated `url()` signing and reads (`download()` fetches
   * through a signed URL for those types).
   */
  apiSecret?: string;
  /**
   * Cloudinary resource_type bucket. Defaults to `"raw"` — the closest match
   * to S3-style "arbitrary bytes" storage. Switch to `"image"`/`"video"` if
   * the bucket holds those types and you want transforms.
   */
  resourceType?: CloudinaryResourceType;
  /**
   * Delivery type. Defaults to `"upload"` (public CDN). Use `"private"` or
   * `"authenticated"` for access-controlled assets — `url()` then mints
   * short-lived signed URLs.
   */
  type?: CloudinaryDeliveryType;
  /**
   * Pre-configured `cloudinary.v2` namespace — escape hatch for callers that
   * have already called `cloudinary.config()` themselves and want the adapter
   * to skip its own configuration. When passed, `cloudName`/`apiKey`/
   * `apiSecret` are ignored for SDK calls but still needed for
   * `signedUploadUrl()` (the adapter computes the signature locally).
   */
  client?: typeof cloudinary;
  /**
   * Serve assets over HTTPS. Defaults to `true`.
   */
  secure?: boolean;
  /**
   * Default expiry, in seconds, for signed URLs returned by `url()` on
   * private/authenticated assets. Per-call `opts.expiresIn` overrides.
   * Defaults to 3600.
   */
  signedUrlExpiresIn?: number;
}

export type CloudinaryAdapter = Adapter<typeof cloudinary> & {
  readonly resourceType: CloudinaryResourceType;
  readonly type: CloudinaryDeliveryType;
  readonly cloudName: string;
};

const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 500;
const CLOUDINARY_API_ROOT = "https://api.cloudinary.com/v1_1";

const EMPTY_CODES: ReadonlySet<string> = new Set();

// Cloudinary errors come in two shapes: the SDK throws an Error with
// `error.http_code` for admin/api calls, and `http_code` for upload errors.
// Both are classified purely by HTTP status; provider code strings are
// inconsistent enough that we don't bother matching on them.
export const mapCloudinaryError = makeErrorMapper({
  codes: {
    conflict: EMPTY_CODES,
    notFound: EMPTY_CODES,
    unauthorized: EMPTY_CODES,
  },
  extract: (err) => {
    if (!isObject(err)) {
      return {};
    }

    // Admin-API errors nest the payload under `error`; upload errors carry
    // `http_code`/`message` at the top level. Prefer the nested block and
    // fall back to the top level field by field.
    const inner = "error" in err && isObject(err.error) ? err.error : err;
    const innerCode = "http_code" in inner ? inner.http_code : undefined;
    const outerCode = "http_code" in err ? err.http_code : undefined;
    const status = [innerCode, outerCode].find(isNumber);
    const innerMessage = "message" in inner ? inner.message : undefined;
    const outerMessage = "message" in err ? err.message : undefined;
    const message = [innerMessage, outerMessage].find(isString);

    return {
      ...(status !== undefined && { status }),
      ...(message && { message }),
    };
  },
  providerLabel: "Cloudinary error",
});

interface CloudinaryCredentials {
  cloudName?: string;
  apiKey?: string;
  apiSecret?: string;
}

interface ResolvedCloudinaryConfig extends CloudinaryCredentials {
  cloudName: string;
}

const parseCloudinaryUrl = (url: string): CloudinaryCredentials => {
  // Format: cloudinary://<api_key>:<api_secret>@<cloud_name>
  const match =
    /^cloudinary:\/\/(?<apiKey>[^:]+):(?<apiSecret>[^@]+)@(?<cloudName>.+)$/u.exec(
      url
    );

  if (!match) {
    return {};
  }

  return {
    apiKey: decodeURIComponent(match[1] ?? ""),
    apiSecret: decodeURIComponent(match[2] ?? ""),
    cloudName: decodeURIComponent(match[3] ?? ""),
  };
};

const resolveConfig = (
  opts: CloudinaryAdapterOptions
): ResolvedCloudinaryConfig => {
  const envUrl = readEnv("CLOUDINARY_URL");
  const envParsed = envUrl ? parseCloudinaryUrl(envUrl) : {};

  const cloudName =
    opts.cloudName ?? readEnv("CLOUDINARY_CLOUD_NAME") ?? envParsed.cloudName;

  const apiKey =
    opts.apiKey ?? readEnv("CLOUDINARY_API_KEY") ?? envParsed.apiKey;

  const apiSecret =
    opts.apiSecret ?? readEnv("CLOUDINARY_API_SECRET") ?? envParsed.apiSecret;

  if (!cloudName) {
    throw new FilesError(
      "Invalid",
      "cloudinary: missing cloudName. Pass `cloudName` (and `apiKey`/`apiSecret` for non-public ops) or set CLOUDINARY_CLOUD_NAME or CLOUDINARY_URL."
    );
  }

  return {
    cloudName,
    ...(apiKey && { apiKey }),
    ...(apiSecret && { apiSecret }),
  };
};

const isNonEmptyString = (value: unknown): value is string =>
  isString(value) && value !== "";

/**
 * Whether a pre-built `client` was configured with the API key + secret that
 * `private_download_url` signs with. The adapter skips `config()` for a
 * client, so its own resolved credentials may not be what the SDK signs with.
 */
const clientCanSign = (client: typeof cloudinary): boolean => {
  // A stand-in client may not implement `config()`; it can't sign then.
  if (!isFunction(client.config)) {
    return false;
  }

  const config: unknown = client.config();

  return (
    isObject(config) &&
    "api_key" in config &&
    isNonEmptyString(config.api_key) &&
    "api_secret" in config &&
    isNonEmptyString(config.api_secret)
  );
};

const toBuffer = async (body: Body): Promise<Buffer> => {
  const normalized = await normalizeBody(body);

  const bytes =
    normalized.data instanceof ReadableStream
      ? await collectStream(normalized.data)
      : normalized.data;

  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
};

// The subset of a Cloudinary resource document the adapter reads. The admin
// API (`api.resource` / `api.resources`) is untyped (`Promise<any>`), so
// results are received into this shape rather than asserted.
interface CloudinaryResource {
  public_id: string;
  bytes?: number;
  format?: string;
  resource_type?: string;
  etag?: string;
  created_at?: string;
}

interface CloudinaryResourcesPage {
  resources?: CloudinaryResource[];
  next_cursor?: string;
}

const resolveContentType = (
  resource: { resource_type?: string; format?: string },
  hint?: string
): string => {
  if (hint) {
    return hint;
  }

  if (resource.resource_type === "image" && resource.format) {
    return `image/${resource.format}`;
  }

  if (resource.resource_type === "video" && resource.format) {
    return `video/${resource.format}`;
  }

  return "application/octet-stream";
};

// What `head()` and `list()` return for an asset (and the metadata half of a
// `download()`), keyed by the caller's key rather than `public_id`.
const toFileInfo = (resource: CloudinaryResource, key: string): FileInfo => ({
  contentType: resolveContentType(resource),
  ...(resource.etag && { etag: resource.etag }),
  key,
  ...(resource.created_at && {
    lastModified: new Date(resource.created_at).getTime(),
  }),
  size: resource.bytes ?? 0,
});

export const cloudinaryAdapter = (
  opts: CloudinaryAdapterOptions = {}
): CloudinaryAdapter => {
  const resourceType: CloudinaryResourceType = opts.resourceType ?? "raw";
  const type: CloudinaryDeliveryType = opts.type ?? "upload";
  const secure = opts.secure ?? true;
  const signedUrlExpiresIn = opts.signedUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  const { cloudName, apiKey, apiSecret } = resolveConfig(opts);

  const sdk = opts.client ?? cloudinary;

  // Cloudinary's SDK keeps configuration as module-level global state. When
  // the caller passes a pre-built `client`, we trust they configured it
  // already. Otherwise we set the config now — note this DOES mutate the
  // global namespace; mounting multiple cloudinary adapters in the same
  // process with different credentials will see only the last config win.
  // Documented as a limitation.
  if (!opts.client) {
    sdk.config({
      ...(apiKey && { api_key: apiKey }),
      ...(apiSecret && { api_secret: apiSecret }),
      cloud_name: cloudName,
      secure,
    });
  }

  // Signed delivery URLs (`private` / `authenticated` reads) need an API key
  // + secret: the adapter's own, or ones a pre-built `client` was configured
  // with. Without them every signing call throws, so declare and refuse
  // honestly instead.
  const ownSigningCredentials =
    apiKey && apiSecret ? { apiKey, apiSecret } : undefined;

  const canSignUrls =
    ownSigningCredentials !== undefined ||
    (opts.client !== undefined && clientCanSign(opts.client));

  const assertCanSignUrls = (): void => {
    if (!canSignUrls) {
      throw new FilesError(
        "Unsupported",
        `cloudinary: \`${type}\` assets are only served through signed URLs, which need both apiKey and apiSecret. Pass them at construction or set CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET / CLOUDINARY_URL (or configure them on the \`client\`).`
      );
    }
  };

  const uploadBuffer = (
    buf: Buffer,
    uploadOpts: UploadApiOptions
  ): Promise<UploadApiResponse> =>
    // Cloudinary's upload_stream is a node Writable that delivers the
    // response via callback — there is no Promise-returning equivalent.
    // oxlint-disable-next-line promise/avoid-new
    new Promise((resolve, reject) => {
      // oxlint-disable-next-line promise/prefer-await-to-callbacks
      const stream = sdk.uploader.upload_stream(uploadOpts, (err, result) => {
        if (err) {
          reject(err);

          return;
        }

        if (!result) {
          reject(
            new FilesError(
              "Provider",
              "cloudinary: upload_stream returned no result"
            )
          );

          return;
        }

        resolve(result);
      });

      stream.end(buf);
    });

  const buildDeliveryUrl = (key: string): string =>
    sdk.url(key, {
      resource_type: resourceType,
      secure,
      type,
    });

  // private / authenticated assets are served only through a signed URL.
  // private_download_url needs the asset's stored format, which callers read
  // from an Admin API `resource` lookup.
  const buildSignedDeliveryUrl = (
    key: string,
    format: string | undefined,
    expiresIn: number
  ): string => {
    if (!format) {
      // The asset itself can't be signed for (no stored format), so this is
      // a deterministic refusal rather than a provider failure.
      throw new FilesError(
        "Unsupported",
        `cloudinary: cannot mint signed URL for "${key}" — resource has no format. Raw assets must store their extension in the public_id.`
      );
    }

    return sdk.utils.private_download_url(key, format, {
      // Sign with the adapter's own credentials when it has them, so a
      // pre-built `client` or another adapter's global `config()` can't
      // change what the URL is signed with.
      ...(ownSigningCredentials && {
        api_key: ownSigningCredentials.apiKey,
        api_secret: ownSigningCredentials.apiSecret,
      }),
      expires_at: Math.floor(Date.now() / 1000) + expiresIn,
      resource_type: resourceType,
      type,
    });
  };

  // The URL a read fetches: the public delivery URL for `upload` assets, a
  // signed one for private / authenticated assets (whose unsigned delivery
  // URL answers 401).
  const readUrl = (key: string, format: string | undefined): string =>
    type === "upload"
      ? buildDeliveryUrl(key)
      : buildSignedDeliveryUrl(key, format, signedUrlExpiresIn);

  // `download()`'s body read. Its caller maps failures (a transport error,
  // a non-OK status) through `mapCloudinaryError`.
  const readBytes = async (
    key: string,
    format: string | undefined,
    signal: AbortSignal | undefined,
    range: ByteRange | undefined
  ): Promise<Uint8Array> => {
    const res = await fetch(readUrl(key, format), {
      ...(signal && { signal }),
      ...(range && { headers: rangeRequestHeaders(range) }),
    });

    assertRangeSatisfiable(res.status, "cloudinary");

    if (!res.ok) {
      // Standard status buckets: 404 → NotFound, 401/403 → Unauthorized,
      // 409/412 → Conflict, anything else → Provider.
      throw statusError(
        res.status,
        `cloudinary: download failed for "${key}"`,
        res.statusText || undefined
      );
    }

    if (range) {
      await assertResponseRangeHonored(res, "cloudinary");
    }

    return new Uint8Array(await res.arrayBuffer());
  };

  const chunkedDriver = (
    credentials: { apiKey: string; apiSecret: string },
    key: string,
    resumableOpts: ResumableDriverOptions
  ): OffsetResumableDriver => {
    // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
    // before a resumable upload ever reaches here.
    const { apiKey: signingKey, apiSecret: signingSecret } = credentials;

    let session:
      | Extract<ResumableUploadSession, { provider: "cloudinary" }>
      | undefined;

    let finalResponse: CloudinaryResource | undefined;
    let contentType = "application/octet-stream";

    const requireSession = () => {
      if (!session) {
        throw new FilesError(
          "Invalid",
          "cloudinary: resumable upload not started."
        );
      }

      return session;
    };

    return {
      adopt(adopted: ResumableUploadSession) {
        if (adopted.provider !== "cloudinary") {
          throw new FilesError(
            "Invalid",
            `Cannot resume a ${adopted.provider} session on a cloudinary adapter.`
          );
        }

        if (adopted.key !== key) {
          throw new FilesError(
            "Invalid",
            "Resume token does not match this upload's key."
          );
        }

        session = adopted;
        ({ contentType } = adopted);
      },
      begin(meta): Promise<ResumableUploadSession> {
        ({ contentType } = meta);
        session = {
          contentType,
          key,
          offset: 0,
          // Cloudinary ties a chunked upload together by this header value.
          provider: "cloudinary",
          // oxlint-disable-next-line sonarjs/pseudo-random -- non-crypto: just a unique-enough tag to correlate chunks of one upload.
          uploadId: `fls-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        };

        return Promise.resolve(session);
      },
      complete(): Promise<UploadResult> {
        if (!finalResponse) {
          throw new FilesError(
            "Provider",
            "cloudinary: upload did not finalize."
          );
        }

        return Promise.resolve({
          contentType: resolveContentType(finalResponse, contentType),
          ...(finalResponse.etag && { etag: finalResponse.etag }),
          key: finalResponse.public_id,
          ...(finalResponse.created_at && {
            lastModified: new Date(finalResponse.created_at).getTime(),
          }),
          size: finalResponse.bytes ?? requireSession().offset,
        });
      },
      discard() {
        // Cloudinary has no abort for an in-progress chunked upload; the
        // partial expires on its own.
        return Promise.resolve();
      },
      mode: "offset",
      partSize:
        isObject(resumableOpts.multipart) && resumableOpts.multipart.partSize
          ? resumableOpts.multipart.partSize
          : 20 * 1024 * 1024,
      probe(): Promise<{ nextOffset: number }> {
        return Promise.resolve({ nextOffset: requireSession().offset });
      },
      async uploadAt({ offset, data, total, signal }): Promise<{
        nextOffset: number;
      }> {
        const current = requireSession();
        const timestamp = Math.floor(Date.now() / 1000);

        // Cloudinary signs every param except file / api_key /
        // resource_type / cloud_name, so a non-default delivery `type` must
        // be both signed and sent — otherwise the asset lands as a public
        // `upload` one that this adapter's type-scoped reads can't see.
        // `invalidate` purges the CDN's copy of an overwritten asset, as a
        // single-shot `upload()` does; it's signed and sent the same way.
        const signature = sdk.utils.api_sign_request(
          {
            invalidate: "true",
            public_id: key,
            timestamp,
            ...(type !== "upload" && { type }),
          },
          signingSecret
        );

        const form = new FormData();
        // SAFETY: `BlobPart` pins the view to `ArrayBuffer` backing (TS 5.7
        // widened typed arrays to `ArrayBufferLike`); the orchestrator
        // slices each chunk from the upload body into a fresh view, never
        // shared memory.
        form.append("file", new Blob([data as BlobPart]), key);
        form.append("api_key", signingKey);
        form.append("timestamp", String(timestamp));
        form.append("signature", signature);
        form.append("invalidate", "true");
        form.append("public_id", key);

        if (type !== "upload") {
          form.append("type", type);
        }

        // An empty body has no valid byte range (`bytes 0--1/0`), so it
        // goes up as a plain single-shot upload instead of a chunk.
        const chunkHeaders =
          data.byteLength > 0
            ? {
                "Content-Range": `bytes ${offset}-${offset + data.byteLength - 1}/${total}`,
                "X-Unique-Upload-Id": current.uploadId,
              }
            : undefined;

        const res = await fetch(
          `${CLOUDINARY_API_ROOT}/${cloudName}/${resourceType}/upload`,
          {
            body: form,
            ...(chunkHeaders && { headers: chunkHeaders }),
            method: "POST",
            ...(signal && { signal }),
          }
        );

        if (!res.ok) {
          // Classified by status like the other resumable drivers: a 401
          // (bad signature) is Unauthorized and isn't retried per chunk.
          const body = await res.text();
          throw statusError(
            res.status,
            "cloudinary: chunk upload failed",
            body.trim() || undefined
          );
        }

        // Cloudinary answers the final chunk with the full upload response
        // (earlier chunks get a partial one without `public_id`). Keep the
        // fields `complete()` reads, each checked as it is read.
        const json: JsonValue = await res.json();

        if (isJsonObject(json) && isString(json.public_id)) {
          finalResponse = {
            ...(isNumber(json.bytes) && { bytes: json.bytes }),
            ...(isString(json.created_at) && { created_at: json.created_at }),
            ...(isString(json.etag) && { etag: json.etag }),
            ...(isString(json.format) && { format: json.format }),
            public_id: json.public_id,
            ...(isString(json.resource_type) && {
              resource_type: json.resource_type,
            }),
          };
        }

        const nextOffset = offset + data.byteLength;
        current.offset = nextOffset;

        return { nextOffset };
      },
    };
  };

  return {
    capabilities: {
      delimiter: "any",
      // Upload / delete / rename webhook notifications.
      events: { format: "cloudinary" },
      // The default `upload` (public) delivery type's `url()` is a permanent
      // CDN URL.
      publicUrl: type === "upload",
      rangeRead: true,
      // No native copy — `copy()` re-uploads by URL into a new asset.
      serverSideCopy: false,
      // `signedUploadUrl()` signs upload params with the API secret, so it
      // needs both `apiKey` and `apiSecret`. The signature binds neither a
      // size limit nor a MIME type, so `maxSize` / `contentType` throw.
      signedUpload: {
        contentType: false,
        maxSize: false,
        supported: Boolean(apiKey && apiSecret),
      },
      // `private` / `authenticated` delivery types sign URLs — given an API
      // key + secret to sign with; the default `upload` (public) delivery type
      // returns an unsigned, permanent CDN URL, so an explicit `expiresIn` is
      // refused by the core gate. No URL carries a Content-Disposition
      // override (`url()` throws on one).
      signedUrl: {
        disposition: false,
        expiry: "exact",
        supported: type !== "upload" && canSignUrls,
      },
    },
    cloudName,
    async copy(from, to) {
      if (type !== "upload") {
        assertCanSignUrls();
      }

      try {
        // Cloudinary has no native copy — `rename` is move-only. Re-upload
        // by URL: Cloudinary fetches `secure_url` and ingests it as a new
        // asset under `to`. Document: copies produce a new asset_id and a
        // new etag, not a byte-identical reference. `invalidate` purges the
        // CDN's copy of a destination it overwrites, as `upload()` does.
        let format: string | undefined;

        if (type !== "upload") {
          // The signed URL Cloudinary fetches needs the source's format.
          const source: CloudinaryResource = await sdk.api.resource(from, {
            resource_type: resourceType,
            type,
          });

          ({ format } = source);
        }

        await sdk.uploader.upload(readUrl(from, format), {
          invalidate: true,
          overwrite: true,
          public_id: to,
          resource_type: resourceType,
          type,
        });
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    async delete(key) {
      try {
        await sdk.uploader.destroy(key, {
          invalidate: true,
          resource_type: resourceType,
          type,
        });
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    async download(key, downloadOpts) {
      if (type !== "upload") {
        assertCanSignUrls();
      }

      try {
        const range = downloadOpts?.range;

        const resourcePromise: Promise<CloudinaryResource> = sdk.api.resource(
          key,
          { resource_type: resourceType, type }
        );

        // Public assets fetch bytes and metadata in parallel; a signed read
        // needs the resource's format first.
        let resource: CloudinaryResource;
        let bytes: Uint8Array;

        if (type === "upload") {
          [resource, bytes] = await Promise.all([
            resourcePromise,
            readBytes(key, undefined, downloadOpts?.signal, range),
          ]);
        } else {
          resource = await resourcePromise;
          bytes = await readBytes(
            key,
            resource.format,
            downloadOpts?.signal,
            range
          );
        }

        return createStoredFile(
          {
            ...toFileInfo(resource, key),
            // `resource.bytes` is the full asset size — for a ranged read the
            // bytes we actually fetched are authoritative.
            size: range
              ? bytes.byteLength
              : (resource.bytes ?? bytes.byteLength),
          },
          { data: bytes, kind: "buffer" }
        );
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    exists(key) {
      return existsByProbe(
        () =>
          sdk.api.resource(key, {
            resource_type: resourceType,
            type,
          }),
        mapCloudinaryError
      );
    },
    async head(key) {
      try {
        const resource: CloudinaryResource = await sdk.api.resource(key, {
          resource_type: resourceType,
          type,
        });

        return toFileInfo(resource, key);
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    async list(listOpts?: ListOptions): Promise<ListResult> {
      try {
        const toItem = (resource: CloudinaryResource): FileInfo =>
          toFileInfo(resource, resource.public_id);

        // resources() lists every public_id under the prefix (recursively),
        // with no native folder mode that matches our API, so gather them all
        // and synthesize the common prefixes in memory. Nested so the flat
        // `list` stays simple.
        const listFolded = async (delimiter: string): Promise<ListResult> => {
          const byKey = new Map<string, CloudinaryResource>();
          let next: string | undefined;

          do {
            // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- pagination: each page uses the next_cursor from the previous response
            const resp: CloudinaryResourcesPage = await sdk.api.resources({
              max_results: MAX_LIST_LIMIT,
              resource_type: resourceType,
              type,
              ...(listOpts?.prefix && { prefix: listOpts.prefix }),
              ...(next && { next_cursor: next }),
            });

            for (const r of resp.resources ?? []) {
              byKey.set(r.public_id, r);
            }

            next = resp.next_cursor;
          } while (next);

          const sortedKeys = [...byKey.keys()].toSorted(compareKeys);

          const page = paginateHierarchy(sortedKeys, {
            delimiter,
            ...(listOpts?.limit !== undefined && { limit: listOpts.limit }),
            ...(listOpts?.prefix !== undefined && { prefix: listOpts.prefix }),
            ...(listOpts?.cursor !== undefined && { cursor: listOpts.cursor }),
          });

          // SAFETY: `sortedKeys` is `byKey`'s own key set and
          // `paginateHierarchy` only returns keys drawn from its input, so
          // every lookup hits.
          return {
            items: page.items.map((key) =>
              toItem(byKey.get(key) as CloudinaryResource)
            ),
            ...(page.cursor && { cursor: page.cursor }),
            ...(page.prefixes.length && { prefixes: page.prefixes }),
          };
        };

        if (listOpts?.delimiter) {
          return await listFolded(listOpts.delimiter);
        }

        const requested = listOpts?.limit ?? DEFAULT_LIST_LIMIT;
        const limit = Math.min(requested, MAX_LIST_LIMIT);

        const response: CloudinaryResourcesPage = await sdk.api.resources({
          max_results: limit,
          resource_type: resourceType,
          type,
          ...(listOpts?.prefix && { prefix: listOpts.prefix }),
          ...(listOpts?.cursor && { next_cursor: listOpts.cursor }),
        });

        const items: FileInfo[] = (response.resources ?? []).map(toItem);

        return {
          ...(response.next_cursor && { cursor: response.next_cursor }),
          items,
        };
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    async move(from, to) {
      try {
        // Cloudinary's `rename` is a native, server-side move — no byte
        // round-trip, unlike copy()'s re-upload-by-URL. It keeps the same
        // asset_id, so this is a true rename rather than a fresh ingest.
        await sdk.uploader.rename(from, to, {
          invalidate: true,
          overwrite: true,
          resource_type: resourceType,
          type,
        });
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    name: "cloudinary",
    raw: sdk,
    resourceType,
    // Chunked uploads are signed with the API secret, so the driver is only
    // attached when both the key and secret resolved — `files.capabilities
    // .resumable` then reports whether pause-able uploads can work.
    ...(ownSigningCredentials && {
      resumableUpload: (
        key: string,
        resumableOpts: ResumableDriverOptions
      ): OffsetResumableDriver =>
        chunkedDriver(ownSigningCredentials, key, resumableOpts),
    }),
    signedUploadUrl(
      key: string,
      signOpts: SignUploadOptions
    ): Promise<SignedUpload> {
      if (!apiKey || !apiSecret) {
        throw new FilesError(
          "Unsupported",
          "cloudinary: signedUploadUrl requires both apiKey and apiSecret. Pass them at construction or set CLOUDINARY_API_KEY / CLOUDINARY_API_SECRET / CLOUDINARY_URL."
        );
      }

      if (signOpts.maxSize !== undefined) {
        throw new FilesError(
          "Unsupported",
          "cloudinary: `maxSize` is not supported for signed upload URLs. Cloudinary upload signatures do not expose a server-enforced content-length-range policy; enforce the limit through your application gateway or omit `maxSize` and accept the unbounded signed upload."
        );
      }

      // `minSize: 0` (no minimum) holds trivially; a positive floor can't be
      // bound into the signature, so fail closed like `maxSize`.
      if (signOpts.minSize !== undefined && signOpts.minSize > 0) {
        throw new FilesError(
          "Unsupported",
          "cloudinary: `minSize` is not supported for signed upload URLs. Cloudinary upload signatures have no minimum-size constraint; pass `minSize: 0` or omit it, and reject small uploads at your application gateway."
        );
      }

      // Cloudinary upload params have no MIME-type field to bind (it detects
      // the format from the bytes), so a `contentType` would only be advisory.
      if (signOpts.contentType) {
        throw new FilesError(
          "Unsupported",
          "cloudinary: `contentType` is not supported for signed upload URLs. Cloudinary detects the format from the uploaded bytes and has no Content-Type field to bind into the upload signature; omit `contentType`, or restrict formats with an upload preset's `allowed_formats`."
        );
      }

      // Cloudinary signatures are computed over a sorted, ampersand-joined
      // parameter set excluding `file`, `cloud_name`, `resource_type`, and
      // `api_key`. The SDK helper handles the sort+hash for us. A non-default
      // delivery `type` is signed and sent so the asset lands as the type this
      // adapter reads.
      const timestamp = Math.floor(Date.now() / 1000);

      const typeParam: Record<string, string> =
        type === "upload" ? {} : { type };

      const signature = sdk.utils.api_sign_request(
        { public_id: key, timestamp, ...typeParam },
        apiSecret
      );

      const url = `${CLOUDINARY_API_ROOT}/${cloudName}/${resourceType}/upload`;

      return Promise.resolve({
        fields: {
          api_key: apiKey,
          public_id: key,
          signature,
          timestamp: String(timestamp),
          ...typeParam,
        },
        method: "POST",
        url,
      });
    },
    type,
    async upload(
      key: string,
      body: Body,
      uploadOpts?: UploadOptions
    ): Promise<UploadResult> {
      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither) — Cloudinary exposes no HTTP
      // cache-header or arbitrary-metadata field on asset content.
      try {
        const buf = await toBuffer(body);

        const response = await uploadBuffer(buf, {
          invalidate: true,
          overwrite: true,
          public_id: key,
          resource_type: resourceType,
          type,
        });

        return {
          contentType: resolveContentType(response, uploadOpts?.contentType),
          ...(response.etag && { etag: response.etag }),
          key: response.public_id,
          ...(response.created_at && {
            lastModified: new Date(response.created_at).getTime(),
          }),
          size: response.bytes,
        };
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
    async url(key: string, urlOpts?: UrlOptions): Promise<string> {
      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "cloudinary: `responseContentDisposition` is not supported. Cloudinary has no per-request Content-Disposition override — set the `attachment` flag on the asset URL via `raw` if you need it."
        );
      }

      try {
        if (type === "upload") {
          return buildDeliveryUrl(key);
        }

        assertCanSignUrls();
        // private / authenticated — sign with expiry. private_download_url
        // needs the asset format, so look the resource up to learn it.
        const expiresIn = urlOpts?.expiresIn ?? signedUrlExpiresIn;

        const resource: CloudinaryResource = await sdk.api.resource(key, {
          resource_type: resourceType,
          type,
        });

        return buildSignedDeliveryUrl(key, resource.format, expiresIn);
      } catch (error) {
        throw mapCloudinaryError(error);
      }
    },
  };
};

export { cloudinaryAdapter as cloudinary };
