import { AppwriteException, Client, Query, Storage } from "node-appwrite";
import { InputFile } from "node-appwrite/file";

import type {
  Adapter,
  Body,
  DownloadOptions,
  FileInfo,
  ListOptions,
  ListResult,
  OffsetResumableDriver,
  ResumableUploadSession,
  SignUploadOptions,
  UploadOptions,
  UploadResult,
  UrlOptions,
} from "../index.js";
import {
  collectStream,
  makeErrorMapper,
  normalizeBody as coreNormalizeBody,
} from "../internal/core.js";
import { defineAdapter } from "../internal/define-adapter.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isFunction, isNumber, isObject, isString } from "../internal/is.js";
import { isJsonObject } from "../internal/json.js";
import type { JsonValue } from "../internal/json.js";
import { createStoredFile } from "../internal/stored-file.js";

export interface AppwriteAdapterOptions {
  /**
   * Appwrite storage bucket ID.
   */
  bucket: string;
  /**
   * Existing client instance or Storage instance.
   * Highest precedence.
   */
  client?: Client | Storage;
  /**
   * Appwrite API endpoint (e.g. `https://cloud.appwrite.io/v1`).
   * Falls back to `APPWRITE_ENDPOINT` then `NEXT_PUBLIC_APPWRITE_ENDPOINT`.
   */
  endpoint?: string;
  /**
   * Appwrite Project ID.
   * Falls back to `APPWRITE_PROJECT_ID` then `NEXT_PUBLIC_APPWRITE_PROJECT_ID`.
   */
  projectId?: string;
  /**
   * Appwrite API Key.
   * Falls back to `APPWRITE_API_KEY` then `APPWRITE_KEY`.
   */
  key?: string;
  /**
   * Set to `true` if the bucket is configured as a public bucket.
   * `url()` will then return a constructed permanent, unsigned URL (the
   * `/view` endpoint, or `/download` for `responseContentDisposition:
   * "attachment"`; any other disposition throws). Otherwise, `url()` throws
   * an error.
   */
  public?: boolean;
}

export type AppwriteAdapter = Adapter<Storage> & {
  readonly bucket: string;
};

const DEFAULT_LIST_LIMIT = 1000;

const EMPTY_CODES: ReadonlySet<string> = new Set();

// Appwrite classifies purely by HTTP status — its `AppwriteException` exposes
// the response code on `err.code`. The shared mapper expects `status`, so
// hoist `code` into `status` here. Non-`AppwriteException` errors fall through
// to the `Provider` bucket.
export const mapAppwriteError = makeErrorMapper({
  codes: {
    conflict: EMPTY_CODES,
    notFound: EMPTY_CODES,
    unauthorized: EMPTY_CODES,
  },
  extract: (err) => {
    if (err instanceof AppwriteException) {
      return {
        ...(err.message && { message: err.message }),
        ...(isNumber(err.code) && { status: err.code }),
      };
    }

    return {};
  },
  providerLabel: "Appwrite error",
});

// Appwrite custom file IDs: max 36 chars, must start with alphanumeric,
// remaining chars are alphanumeric/`.`/`-`/`_`. Surfaced as a clear FilesError
// before hitting the API so callers see what's wrong instead of an opaque 400.
// Checked on every key-taking method, not just writes: node-appwrite
// `encodeURIComponent`s the ID into the path but leaves `.` alone, so a key of
// `..` or `.` would be resolved as a dot segment by `new URL()` and address
// the bucket (`DELETE /storage/buckets/{bucketId}`) or its file listing
// instead of a file.
const APPWRITE_KEY_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,35}$/u;

const assertAppwriteKey = (key: string, label = "key"): void => {
  if (!APPWRITE_KEY_RE.test(key)) {
    throw new FilesError(
      "Invalid",
      `appwrite: ${label} "${key}" is not a valid Appwrite file ID — must be 1-36 chars, start with [a-zA-Z0-9], and use only [a-zA-Z0-9._-] (no slashes).`
    );
  }
};

// Runtime guard for untyped (JS) callers: `Body` is already the static type.
const isSupportedBody = (body: Body): boolean =>
  // oxlint-disable-next-line sonarjs/expression-complexity -- a flat body-type guard; each instanceof check is a distinct supported Body shape, splitting would just scatter the union
  isString(body) ||
  body instanceof Uint8Array ||
  body instanceof ArrayBuffer ||
  ArrayBuffer.isView(body) ||
  body instanceof Blob ||
  body instanceof ReadableStream;

// `InputFile.fromBuffer` has no streaming form, so streamed bodies must be
// drained up-front. Other Body shapes already arrive as `Uint8Array` from
// the shared helper.
const toInputFile = async (
  body: Body,
  filename: string,
  signal?: AbortSignal
): Promise<InputFile> => {
  if (!isSupportedBody(body)) {
    throw new FilesError(
      "Invalid",
      "Unsupported body type for Appwrite adapter"
    );
  }

  const { data } = await coreNormalizeBody(body);

  const bytes =
    data instanceof ReadableStream ? await collectStream(data, signal) : data;

  return InputFile.fromBuffer(Buffer.from(bytes), filename);
};

// Appwrite answers `createFile` onto a file ID that already exists with 409
// `storage_file_already_exists`.
const isFileExistsConflict = (cause: unknown): boolean =>
  cause instanceof AppwriteException &&
  cause.code === 409 &&
  (!cause.type || cause.type === "storage_file_already_exists");

/** The fields of Appwrite's `File` model that say how much of it arrived. */
interface UploadedFile {
  chunksTotal?: number;
  chunksUploaded?: number;
  sizeOriginal?: number;
}

// Appwrite answers 409 only for a file that is complete. Onto one that an
// earlier chunked upload left unfinished, a create succeeds but adds its bytes
// to the old ones, and the response keeps the old file's size and chunk count.
const joinedOldUpload = (file: UploadedFile, size: number): boolean =>
  (file.sizeOriginal ?? size) !== size ||
  (file.chunksUploaded ?? 0) < (file.chunksTotal ?? 0);

// `url()` can honor only a bare `attachment`: Appwrite's `/download` endpoint
// serves `Content-Disposition: attachment` (naming the file after its stored
// name). There is no per-request override, so a custom filename or `inline`
// can't be applied.
const BARE_ATTACHMENT = /^\s*attachment\s*$/iu;

// `url()` hands out a permanent view URL only for a public bucket, and only
// when the endpoint and project it's built from are known (else it throws).
const servesPublicUrl = (
  isPublic: boolean | undefined,
  endpoint: string | undefined,
  projectId: string | undefined
): boolean => Boolean(isPublic && endpoint && projectId);

// Appwrite's chunked upload uses a fixed 5 MiB chunk; every chunk but the last
// must be exactly that size, so this isn't caller-tunable.
const CHUNK_BYTES = 5 * 1024 * 1024;

type Chunk = Parameters<OffsetResumableDriver["uploadAt"]>[0];

// Whether the server has this chunk and every one before it, as parts of a
// file of this size.
const countsChunk = (file: UploadedFile, { offset, total }: Chunk): boolean => {
  const chunks = Math.ceil(total / CHUNK_BYTES);
  const sent = offset / CHUNK_BYTES + 1;

  return (
    (file.sizeOriginal ?? total) === total &&
    (file.chunksTotal ?? chunks) === chunks &&
    (file.chunksUploaded ?? sent) >= sent
  );
};

/** What the resumable driver keeps of the `File` model each chunk answers with. */
interface ChunkedFile extends UploadedFile {
  $id: string;
  mimeType?: string;
}

interface ChunkedUploadConfig {
  apiKey: string;
  endpoint: string;
  projectId: string;
}

// All three are needed to authenticate a raw chunk request.
const chunkedUploadConfigOf = (
  endpoint: string | undefined,
  projectId: string | undefined,
  apiKey: string | undefined
): ChunkedUploadConfig | undefined =>
  endpoint && projectId && apiKey ? { apiKey, endpoint, projectId } : undefined;

const isStorageInstance = (candidate: unknown): candidate is Storage =>
  isObject(candidate) &&
  "createFile" in candidate &&
  isFunction(candidate.createFile);

export const appwrite = (opts: AppwriteAdapterOptions): AppwriteAdapter => {
  let storage: Storage;
  let { endpoint, projectId } = opts;
  // Captured for the raw chunked (resumable) upload path, which the node SDK
  // doesn't expose. Only available when the adapter builds its own client from
  // an API key — a pre-built `client` keeps its key private, so no resumable
  // driver is attached there.
  let apiKey: string | undefined;

  if (opts.client) {
    if (isStorageInstance(opts.client)) {
      storage = opts.client;
      const innerClient = storage.client;

      if (innerClient?.config) {
        endpoint ??= innerClient.config.endpoint;
        projectId ??= innerClient.config.project;
      }
    } else {
      const { client } = opts;
      storage = new Storage(client);

      if (client.config) {
        endpoint ??= client.config.endpoint;
        projectId ??= client.config.project;
      }
    }
  } else {
    endpoint ??=
      readEnv("APPWRITE_ENDPOINT") ??
      readEnv("NEXT_PUBLIC_APPWRITE_ENDPOINT") ??
      "https://cloud.appwrite.io/v1";

    projectId ??=
      readEnv("APPWRITE_PROJECT_ID") ??
      readEnv("NEXT_PUBLIC_APPWRITE_PROJECT_ID");

    const key =
      opts.key ?? readEnv("APPWRITE_API_KEY") ?? readEnv("APPWRITE_KEY");

    apiKey = key;

    if (!projectId) {
      throw new FilesError(
        "Invalid",
        "Appwrite adapter requires a projectId or an existing client"
      );
    }

    const client = new Client();
    client.setEndpoint(endpoint).setProject(projectId);

    if (key) {
      client.setKey(key);
    }

    storage = new Storage(client);
  }

  // The `/view` endpoint rather than `/download`: node-appwrite parses any
  // response labelled `application/json`, whatever was asked for, and
  // `/download` labels a file with its own type. A JSON file would come back
  // as an object instead of its bytes. `/view` serves the same bytes and
  // labels every type a browser can't show, JSON included, `text/plain`.
  const readBytes = async (fileId: string): Promise<ArrayBuffer> => {
    const bytes = await storage.getFileView({ bucketId: opts.bucket, fileId });

    if (!(bytes instanceof ArrayBuffer)) {
      throw new FilesError(
        "Provider",
        `appwrite: the response for "${fileId}" was labelled as JSON and parsed by node-appwrite, so the file's bytes are lost.`
      );
    }

    return bytes;
  };

  const deleteIfPresent = async (fileId: string): Promise<void> => {
    try {
      await storage.deleteFile({ bucketId: opts.bucket, fileId });
    } catch (error) {
      // Already gone (a concurrent delete) is fine: the caller creates next.
      if (mapAppwriteError(error).code !== "NotFound") {
        throw error;
      }
    }
  };

  // Upload semantics everywhere else overwrite, but Appwrite has no content
  // update for a file ID: `createFile` onto an existing ID answers 409, or
  // joins what an unfinished upload left there. Replace either by deleting the
  // existing file and creating again. Not atomic — the key is briefly absent,
  // and the new file starts from the bucket's permissions (file-level
  // permissions on the old file aren't carried over). Conditional uploads
  // never reach here: the adapter declares no `conditional` support.
  const createOrReplace = async (
    fileId: string,
    file: InputFile
  ): Promise<{ $id: string; mimeType: string; sizeOriginal: number }> => {
    const create = () =>
      storage.createFile({ bucketId: opts.bucket, file, fileId });

    const size = await file.size();

    try {
      const created = await create();

      if (!joinedOldUpload(created, size)) {
        return created;
      }
    } catch (error) {
      if (!isFileExistsConflict(error)) {
        throw error;
      }
    }

    await deleteIfPresent(fileId);

    const created = await create();

    if (joinedOldUpload(created, size)) {
      throw new FilesError(
        "Conflict",
        `appwrite: another upload to "${fileId}" is running at the same time, so the file is incomplete or mixed. Upload it again.`
      );
    }

    return created;
  };

  // Endpoint, project, and API key for the raw chunked-upload requests, which
  // the node SDK doesn't expose. Only resolvable when the adapter built its
  // own client from an API key.
  const chunkedUploadConfig = chunkedUploadConfigOf(
    endpoint,
    projectId,
    apiKey
  );

  const chunkedDriver = (
    cfg: ChunkedUploadConfig,
    key: string
  ): OffsetResumableDriver => {
    assertAppwriteKey(key);

    // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
    // before a resumable upload ever reaches here.
    let session:
      | Extract<ResumableUploadSession, { provider: "appwrite" }>
      | undefined;

    let finalFile: ChunkedFile | undefined;

    let contentType = "application/octet-stream";

    const requireSession = () => {
      if (!session) {
        throw new FilesError(
          "Invalid",
          "appwrite: resumable upload not started."
        );
      }

      return session;
    };

    const sendChunk = async (
      fileId: string,
      { data, offset, signal, total }: Chunk
    ): Promise<ChunkedFile> => {
      const form = new FormData();
      form.append("fileId", fileId);
      // SAFETY: `BlobPart` pins the view to `ArrayBuffer` backing (TS 5.7
      // widened typed arrays to `ArrayBufferLike`); the orchestrator
      // slices each chunk from the upload body into a fresh view, never
      // shared memory.
      form.append("file", new Blob([data as BlobPart]), key);

      const res = await fetch(
        `${cfg.endpoint}/storage/buckets/${opts.bucket}/files`,
        {
          body: form,
          headers: {
            "Content-Range": `bytes ${offset}-${offset + data.byteLength - 1}/${total}`,
            "X-Appwrite-ID": fileId,
            "X-Appwrite-Key": cfg.apiKey,
            "X-Appwrite-Project": cfg.projectId,
          },
          method: "POST",
          // Never follow a redirect: `fetch` re-sends custom headers, so the
          // API key would go to whatever host the redirect names.
          // node-appwrite refuses redirects on every SDK call the same way
          // (31.1+). The 3xx then fails below like any other refusal.
          redirect: "manual",
          ...(signal && { signal }),
        }
      );

      if (!res.ok) {
        const text = await res.text();
        // Classify by status like every SDK call (409 when the file ID
        // already exists, 401/403, 404), so a definitive refusal isn't
        // retried as a transient Provider error.
        throw mapAppwriteError(
          new AppwriteException(
            `appwrite: chunk upload failed (HTTP ${res.status}): ${text}`.trim(),
            res.status,
            "",
            text
          )
        );
      }

      // Appwrite answers every chunk with the `File` model; keep only the
      // fields this driver reads, each checked as it is read.
      const json: JsonValue = await res.json();
      const file = isJsonObject(json) ? json : {};

      return {
        $id: isString(file.$id) ? file.$id : fileId,
        ...(isNumber(file.chunksTotal) && { chunksTotal: file.chunksTotal }),
        ...(isNumber(file.chunksUploaded) && {
          chunksUploaded: file.chunksUploaded,
        }),
        ...(isString(file.mimeType) && { mimeType: file.mimeType }),
        ...(isNumber(file.sizeOriginal) && { sizeOriginal: file.sizeOriginal }),
      };
    };

    return {
      adopt(adopted: ResumableUploadSession) {
        if (adopted.provider !== "appwrite") {
          throw new FilesError(
            "Invalid",
            `Cannot resume a ${adopted.provider} session on an appwrite adapter.`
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
          fileId: key,
          key,
          offset: 0,
          provider: "appwrite",
        };

        return Promise.resolve(session);
      },
      complete(): Promise<UploadResult> {
        // `uploadAt` records every chunk's response, and the orchestrator
        // always sends at least one chunk before completing, so `finalFile`
        // is the last (complete) file. Fall back to the session for safety.
        const current = requireSession();

        return Promise.resolve({
          contentType: finalFile?.mimeType ?? contentType,
          key: finalFile?.$id ?? current.fileId,
          size: finalFile?.sizeOriginal ?? current.offset,
        });
      },
      async discard() {
        // Only delete a file this upload created: one exists once a chunk
        // (or the 0-byte create) has landed. Before that, whatever sits at
        // the key isn't ours — Appwrite refuses a chunked upload onto an
        // existing file ID, so `control.abort()` after that refusal (or
        // before the first chunk) must leave the existing file alone.
        if (!finalFile && (session?.offset ?? 0) === 0) {
          return;
        }

        try {
          // And only while it's still partial. A token whose upload has
          // since finished (a stale `control.toJSON()` passed to
          // `files.abortUpload()`, or an abort after the last chunk landed)
          // now names a complete file, which is not this call's to delete.
          const file = await storage.getFile({
            bucketId: opts.bucket,
            fileId: key,
          });

          if (file.chunksUploaded >= file.chunksTotal) {
            return;
          }

          await storage.deleteFile({ bucketId: opts.bucket, fileId: key });
        } catch {
          // Best-effort — a partial chunked upload may not be deletable.
        }
      },
      mode: "offset",
      partSize: CHUNK_BYTES,
      probe(): Promise<{ nextOffset: number }> {
        return Promise.resolve({ nextOffset: requireSession().offset });
      },
      async uploadAt(chunk): Promise<{ nextOffset: number }> {
        const current = requireSession();

        if (chunk.data.byteLength === 0) {
          // A 0-byte body arrives as one empty chunk, which has no valid
          // Content-Range (`bytes 0--1/0`): create it in a single request,
          // exactly like `upload()`.
          try {
            const created = await createOrReplace(
              current.fileId,
              InputFile.fromBuffer(new Uint8Array(), key)
            );

            finalFile = {
              $id: created.$id,
              mimeType: created.mimeType,
              sizeOriginal: created.sizeOriginal,
            };
          } catch (error) {
            throw mapAppwriteError(error);
          }

          return { nextOffset: 0 };
        }

        let file = await sendChunk(current.fileId, chunk);

        // Another upload's unfinished file was at the key, and this first
        // chunk joined it. Replace it, as `upload()` does.
        if (chunk.offset === 0 && !countsChunk(file, chunk)) {
          await deleteIfPresent(current.fileId);
          file = await sendChunk(current.fileId, chunk);
        }

        if (!countsChunk(file, chunk)) {
          throw new FilesError(
            "Conflict",
            `appwrite: the chunks sent earlier for "${key}" are gone, because the key was deleted or uploaded again meanwhile. Delete it and start over.`
          );
        }

        finalFile = file;
        const nextOffset = chunk.offset + chunk.data.byteLength;
        current.offset = nextOffset;

        return { nextOffset };
      },
    };
  };

  // `contentType` is silently dropped — Appwrite's createFile auto-detects
  // mime from the payload and has no override. `cacheControl` and
  // `metadata` throw at upload time (Appwrite has no equivalent fields),
  // matching the dropbox/box pattern instead of swallowing a caller's
  // explicit intent. Documented on the adapter's limitations section.
  return defineAdapter<AppwriteAdapter>(mapAppwriteError, {
    bucket: opts.bucket,
    capabilities: {
      // Project webhooks for storage file events.
      events: { format: "appwrite" },
      publicUrl: servesPublicUrl(opts.public, endpoint, projectId),
      // No native copy — `copy()` downloads the source and creates a new file.
      serverSideCopy: false,
      // No `signedUrl`: Appwrite SDKs can't mint signed read URLs with API
      // keys — `url()` returns a permanent view URL under `{ public: true }`,
      // else throws, so an explicit `expiresIn` is refused by the core gate.
      // No `signedUpload` either: there is no presigned upload primitive, so
      // `signedUploadUrl()` always throws.
    },
    copy: async (from: string, to: string) => {
      assertAppwriteKey(from, "copy source");
      assertAppwriteKey(to, "copy destination");

      // Use `to` as the InputFile filename rather than fetching the
      // source's display name — saves a roundtrip per copy. Appwrite's
      // storage identity is the file ID, and the destination key is
      // already what callers expect to see.
      const buffer = await readBytes(from);

      const inputFile = InputFile.fromBuffer(Buffer.from(buffer), to);
      await createOrReplace(to, inputFile);
    },
    delete: async (key: string) => {
      assertAppwriteKey(key);

      await storage.deleteFile({ bucketId: opts.bucket, fileId: key });
    },
    download: async (key: string, _opts?: DownloadOptions) => {
      assertAppwriteKey(key);

      const [stat, buffer] = await Promise.all([
        storage.getFile({ bucketId: opts.bucket, fileId: key }),
        readBytes(key),
      ]);

      return createStoredFile(
        {
          contentType: stat.mimeType,
          key,
          size: stat.sizeOriginal,
        },
        { data: new Uint8Array(buffer), kind: "buffer" }
      );
    },
    head: async (key: string) => {
      assertAppwriteKey(key);

      const stat = await storage.getFile({
        bucketId: opts.bucket,
        fileId: key,
      });

      return {
        contentType: stat.mimeType,
        key,
        size: stat.sizeOriginal,
      };
    },
    list: async (listOpts?: ListOptions): Promise<ListResult> => {
      const limit = listOpts?.limit ?? DEFAULT_LIST_LIMIT;
      const queries: string[] = [Query.limit(limit)];

      if (listOpts?.prefix) {
        // Query on `$id` (the canonical key) rather than `name` (Appwrite's
        // display filename). For SDK-controlled flows the two are equal —
        // `upload()` sets both to the user-supplied key — but for files
        // created via the console or REST they can diverge, and filtering
        // on the field we don't return would leak unrelated results.
        queries.push(Query.startsWith("$id", listOpts.prefix));
      }

      if (listOpts?.cursor) {
        queries.push(Query.cursorAfter(listOpts.cursor));
      }

      const response = await storage.listFiles({
        bucketId: opts.bucket,
        queries,
        total: false,
      });

      const items: FileInfo[] = response.files.map((file) => ({
        contentType: file.mimeType,
        key: file.$id,
        size: file.sizeOriginal,
      }));

      let nextCursor: string | undefined;

      if (response.files.length === limit) {
        nextCursor = response.files.at(-1)?.$id;
      }

      return {
        cursor: nextCursor,
        items,
      };
    },
    name: "appwrite",
    raw: storage,
    // The chunked (resumable) path is raw HTTP authenticated with the API
    // key, so the driver is only attached when the adapter built its own
    // client from one — a pre-built `client` keeps its key private.
    ...(chunkedUploadConfig && {
      resumableUpload: (key: string): OffsetResumableDriver =>
        chunkedDriver(chunkedUploadConfig, key),
    }),
    signedUploadUrl: (_key: string, _opts: SignUploadOptions) =>
      Promise.reject(
        new FilesError(
          "Unsupported",
          "appwrite: signedUploadUrl is not supported. Appwrite has no presigned upload primitive — use a JWT or the client SDK for direct uploads."
        )
      ),
    upload: async (key: string, body: Body, uploadOpts?: UploadOptions) => {
      assertAppwriteKey(key);

      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither) — Appwrite's `createFile` has no
      // arbitrary-metadata or cache-header field.
      const inputFile = await toInputFile(body, key, uploadOpts?.signal);
      const response = await createOrReplace(key, inputFile);

      return {
        contentType: response.mimeType,
        key: response.$id,
        size: response.sizeOriginal,
      };
    },
    url: (key: string, urlOpts?: UrlOptions) => {
      if (!opts.public) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "appwrite: url() is not supported. Appwrite SDKs cannot mint signed read URLs with API keys — set { public: true } on the adapter for a public bucket to return a permanent view URL."
          )
        );
      }

      if (!endpoint || !projectId) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "appwrite: missing endpoint or projectId required for URL generation"
          )
        );
      }

      try {
        assertAppwriteKey(key);
      } catch (error) {
        return Promise.reject(error);
      }

      const disposition = urlOpts?.responseContentDisposition;

      if (disposition && !BARE_ATTACHMENT.test(disposition)) {
        return Promise.reject(
          dispositionUnsupported(
            `appwrite: responseContentDisposition ${JSON.stringify(disposition)} is not supported. Appwrite URLs carry no per-request Content-Disposition override; only a bare "attachment" is honored (via the /download endpoint, which names the file after its stored name).`
          )
        );
      }

      const endpointName = disposition ? "download" : "view";

      return Promise.resolve(
        `${endpoint}/storage/buckets/${opts.bucket}/files/${key}/${endpointName}?project=${projectId}`
      );
    },
  });
};
