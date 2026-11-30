import type {
  Adapter,
  FileInfo,
  ListResult,
  SignedUpload,
  StoredFile,
  UploadResult,
  UrlOptions,
} from "../index.js";
import { collectStream, normalizeBody } from "../internal/core.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isFunction } from "../internal/is.js";
import { createStoredFile } from "../internal/stored-file.js";

// Convex assigns the storage id (`Id<"_storage">`, an opaque string); the
// caller never chooses it. So the adapter treats that id as the unified
// `key`. We type ids as plain `string` here — a real `Id<"_storage">` is a
// branded string and assignable to it.
// oxlint-disable-next-line sonarjs/redundant-type-aliases -- names the domain concept (a Convex `_storage` id) at every use site; not dead weight.
type ConvexStorageId = string;

// A row of the `_storage` system table. Fields are fixed by Convex: there is
// no writable user-metadata field, so `metadata` always round-trips as
// `undefined`.
interface ConvexStorageDoc {
  _id: ConvexStorageId;
  _creationTime: number;
  contentType?: string | null;
  sha256: string;
  size: number;
}

// The subset of `ctx.storage` the adapter touches. A real `StorageReader` /
// `StorageWriter` / `StorageActionWriter` stays structurally assignable here
// because these parameters (`ConvexStorageId` = `string`) are wider than
// Convex's `Id<"_storage"> | string`. `getUrl` is the only member present in
// every function context; the rest are optional because Convex gates them by
// context (`store`/`get` are in actions, and in mutations from Convex 1.48;
// `delete` / `generateUploadUrl` are writer-only) and the adapter
// feature-detects them.
interface ConvexStorageLike {
  getUrl: (storageId: ConvexStorageId) => Promise<string | null>;
  store?: (
    blob: Blob,
    options?: { sha256?: string }
  ) => Promise<ConvexStorageId>;
  get?: (storageId: ConvexStorageId) => Promise<Blob | null>;
  getMetadata?: (storageId: ConvexStorageId) => Promise<{
    contentType: string | null;
    sha256: string;
    size: number;
  } | null>;
  delete?: (storageId: ConvexStorageId) => Promise<void>;
  generateUploadUrl?: () => Promise<string>;
}

interface ConvexPaginationResult {
  page: ConvexStorageDoc[];
  isDone: boolean;
  continueCursor: string;
}

interface ConvexSystemQuery {
  paginate: (opts: {
    numItems: number;
    cursor: string | null;
  }) => Promise<ConvexPaginationResult>;
}

// `ctx.db.system`, available only in queries and mutations. Used by `list()`
// (the only way to enumerate stored files) and as the preferred metadata
// source for `head()`. `get` takes the table name first to match Convex's
// primary `db.get(table, id)` overload.
interface ConvexSystemReader {
  // Method syntax (not an arrow property) is deliberate: TypeScript checks
  // method parameters bivariantly, which lets Convex's real `db.system.get`
  // (whose `id` is a branded `Id<"_storage">`) be assigned here despite our
  // widened `string` parameter. An arrow-property/function type would be
  // checked contravariantly and reject that assignment.
  // oxlint-disable-next-line typescript/method-signature-style -- see above; method bivariance is required for the real Convex ctx to be assignable.
  get(
    table: "_storage",
    storageId: ConvexStorageId
  ): Promise<ConvexStorageDoc | null>;
  query: (tableName: "_storage") => ConvexSystemQuery;
}

/**
 * The Convex function context the adapter wraps — the `ctx` passed to your
 * `action`, `mutation`, or `query` handler. Only `ctx.storage` (with `getUrl`)
 * and the optional `ctx.db.system` are used, so any real Convex context is
 * structurally assignable.
 */
export interface ConvexCtx {
  storage: ConvexStorageLike;
  db?: { system: ConvexSystemReader };
}

export interface ConvexAdapterOptions {
  /**
   * The Convex function context (`ctx`) for the current request. Construct the
   * adapter per-call inside a Convex function: `convex({ ctx })`.
   *
   * Which operations work depends on the context Convex gives you:
   * - **action / httpAction** — `upload`, `download`, `delete`, `url`, `head`,
   *   `exists`. `list` throws (no `ctx.db`).
   * - **mutation** — `delete`, `url`, `head`, `exists`, `list`. On Convex 1.48
   *   and later also `upload` and `download` (`ctx.storage.store` / `get`
   *   reached mutations then, and their bytes count toward the mutation's
   *   transaction limits); on older versions those two throw.
   * - **query** — `url`, `head`, `exists`, `list` (all read-only).
   *
   * The adapter feature-detects the underlying primitive and throws a
   * descriptive error when it is unavailable in the current context.
   */
  ctx: ConvexCtx;
}

export type ConvexAdapter = Adapter<ConvexCtx>;

const OCTET_STREAM = "application/octet-stream";

// Convex surfaces "missing" mostly as `null` returns (handled inline), so the
// mapper just classifies thrown errors: not-found phrasing → NotFound, every
// other failure → Provider with the original preserved as `cause`.
const mapConvexError = (cause: unknown): FilesError => {
  if (cause instanceof FilesError) {
    return cause;
  }

  const message = cause instanceof Error ? cause.message : String(cause);

  if (/not found|could not find|does not exist|nonexistent/iu.test(message)) {
    return new FilesError("NotFound", message, cause);
  }

  return new FilesError("Provider", message, cause);
};

const NEEDS_BLOB_ACCESS =
  "needs ctx.storage.store / ctx.storage.get, which this context doesn't have: queries never do, and mutations only from Convex 1.48. Call it from a Convex action, or from a mutation on Convex 1.48 or later.";

export const convex = (opts: ConvexAdapterOptions): ConvexAdapter => {
  const ctx = opts?.ctx;

  // `ctx` is typed, but the adapter is built from a caller-supplied Convex
  // context, so feature-detect the one member every context must carry.
  if (!ctx || !isFunction(ctx.storage?.getUrl)) {
    throw new FilesError(
      "Invalid",
      "convex adapter: `ctx` is required. Pass the Convex function context — `convex({ ctx })` — from inside an action, mutation, or query."
    );
  }

  const { storage } = ctx;

  // Read sha256/size/contentType for `key`. Prefers the system table
  // (`ctx.db.system`, queries/mutations) which also carries `_creationTime`;
  // falls back to the deprecated `ctx.storage.getMetadata` (actions). Returns
  // `undefined` when the file is missing or no metadata source is available.
  const readMeta = async (
    key: ConvexStorageId
  ): Promise<
    | {
        size: number;
        contentType: string;
        sha256: string;
        lastModified?: number;
      }
    | undefined
  > => {
    if (ctx.db) {
      const doc = await ctx.db.system.get("_storage", key);

      return doc
        ? {
            contentType: doc.contentType ?? OCTET_STREAM,
            lastModified: doc._creationTime,
            sha256: doc.sha256,
            size: doc.size,
          }
        : undefined;
    }

    if (isFunction(storage.getMetadata)) {
      const meta = await storage.getMetadata(key);

      return meta
        ? {
            contentType: meta.contentType ?? OCTET_STREAM,
            sha256: meta.sha256,
            size: meta.size,
          }
        : undefined;
    }

    return undefined;
  };

  const adapter: ConvexAdapter = {
    capabilities: {
      // `url()` returns a permanent Convex serving URL in every context.
      publicUrl: true,
      // Convex storage ids are immutable — `copy()` is unsupported (throws).
      serverSideCopy: false,
      // No `signedUrl`: the serving URL is unsigned and non-expiring, so an
      // explicit `expiresIn` is refused by the core gate. No `signedUpload`:
      // `generateUploadUrl()` can't bind the key or any constraint, so
      // `signedUploadUrl()` always throws.
    },
    copy(_from, _to): Promise<void> {
      return Promise.reject(
        new FilesError(
          "Unsupported",
          "convex: copy() is not supported. Convex assigns immutable storage ids and cannot copy to a caller-chosen key — download() the source and upload() it back, then track the new id."
        )
      );
    },

    async delete(key) {
      if (!isFunction(storage.delete)) {
        throw new FilesError(
          "Unsupported",
          "convex: delete() requires a mutation or action context (ctx.storage.delete); it is unavailable in queries."
        );
      }

      try {
        await storage.delete(key);
      } catch (error) {
        const mapped = mapConvexError(error);

        // Idempotent: deleting a missing key is a no-op, matching the contract.
        if (mapped.code === "NotFound") {
          return;
        }

        throw mapped;
      }
    },

    async download(key): Promise<StoredFile> {
      if (!isFunction(storage.get)) {
        throw new FilesError(
          "Unsupported",
          `convex: download() ${NEEDS_BLOB_ACCESS}`
        );
      }

      let blob: Blob | null;

      try {
        blob = await storage.get(key);
      } catch (error) {
        throw mapConvexError(error);
      }

      if (!blob) {
        throw new FilesError("NotFound", `convex: not found: ${key}`);
      }

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const meta = await readMeta(key);

      return createStoredFile(
        {
          contentType: meta?.contentType ?? (blob.type || OCTET_STREAM),
          ...(meta?.sha256 && { etag: meta.sha256 }),
          key,
          ...(meta?.lastModified !== undefined && {
            lastModified: meta.lastModified,
          }),
          size: meta?.size ?? bytes.byteLength,
        },
        { data: bytes, kind: "buffer" }
      );
    },

    async exists(key) {
      try {
        const url = await storage.getUrl(key);

        return url !== null;
      } catch (error) {
        const mapped = mapConvexError(error);

        if (mapped.code === "NotFound") {
          return false;
        }

        throw mapped;
      }
    },

    async head(key): Promise<FileInfo> {
      let meta: Awaited<ReturnType<typeof readMeta>>;

      try {
        meta = await readMeta(key);
      } catch (error) {
        throw mapConvexError(error);
      }

      if (!meta) {
        // No metadata row — confirm existence via getUrl so a present-but-
        // metadata-less file still heads with minimal info rather than 404ing.
        let url: string | null;

        try {
          url = await storage.getUrl(key);
        } catch (error) {
          throw mapConvexError(error);
        }

        if (url === null) {
          throw new FilesError("NotFound", `convex: not found: ${key}`);
        }

        meta = { contentType: OCTET_STREAM, sha256: "", size: 0 };
      }

      return {
        contentType: meta.contentType,
        ...(meta.sha256 && { etag: meta.sha256 }),
        key,
        ...(meta.lastModified !== undefined && {
          lastModified: meta.lastModified,
        }),
        size: meta.size,
      };
    },

    async list(options): Promise<ListResult> {
      if (!ctx.db) {
        throw new FilesError(
          "Unsupported",
          "convex: list() requires a query or mutation context (ctx.db.system); it is unavailable in actions. Call files.list() from a Convex query or mutation."
        );
      }

      let result: ConvexPaginationResult;

      try {
        result = await ctx.db.system.query("_storage").paginate({
          cursor: options?.cursor ?? null,
          numItems: options?.limit ?? 1000,
        });
      } catch (error) {
        throw mapConvexError(error);
      }

      // Storage ids are opaque (not hierarchical), so `prefix` is rarely
      // meaningful here; applied as a literal id prefix for consistency.
      const prefix = options?.prefix;

      const items: FileInfo[] = result.page.flatMap((doc) =>
        prefix && !doc._id.startsWith(prefix)
          ? []
          : [
              {
                contentType: doc.contentType ?? OCTET_STREAM,
                etag: doc.sha256,
                key: doc._id,
                lastModified: doc._creationTime,
                size: doc.size,
              },
            ]
      );

      return {
        items,
        ...(!result.isDone && { cursor: result.continueCursor }),
      };
    },

    name: "convex",
    raw: ctx,

    signedUploadUrl(_key): Promise<SignedUpload> {
      if (!isFunction(storage.generateUploadUrl)) {
        return Promise.reject(
          new FilesError(
            "Unsupported",
            "convex: signedUploadUrl() requires a mutation or action context (ctx.storage.generateUploadUrl); it is unavailable in queries."
          )
        );
      }

      return Promise.reject(
        new FilesError(
          "Unsupported",
          "convex: signedUploadUrl() is not supported. Convex generateUploadUrl() cannot bind the caller's key, expiresIn, maxSize, minSize, or contentType into the issued upload capability; upload through a Convex action (or a mutation on Convex 1.48+) with files.upload() instead."
        )
      );
    },
    async upload(_key, body, options): Promise<UploadResult> {
      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter declares neither `metadata` nor `cacheControl`)
      // — Convex's _storage table is fixed to contentType/sha256/size.
      if (!isFunction(storage.store)) {
        throw new FilesError(
          "Unsupported",
          `convex: upload() ${NEEDS_BLOB_ACCESS}`
        );
      }

      // The caller-supplied `key` is ignored: Convex assigns the id. It is
      // returned as `UploadResult.key`.
      const normalized = await normalizeBody(body, options?.contentType);

      const bytes =
        normalized.data instanceof ReadableStream
          ? await collectStream(normalized.data)
          : normalized.data;

      // SAFETY: `BlobPart` pins the view to `ArrayBuffer` backing (TS 5.7
      // widened typed arrays to `ArrayBufferLike`). `bytes` is freshly
      // allocated by `normalizeBody`/`collectStream` or is the caller's own
      // `Body` view, which the SDK documents as plain upload bytes.
      const blob = new Blob([bytes as BlobPart], {
        type: normalized.contentType,
      });

      let id: ConvexStorageId;

      try {
        id = await storage.store(blob);
      } catch (error) {
        throw mapConvexError(error);
      }

      // The file is stored and Convex assigned its id: a failed metadata read
      // must not fail the upload, or the caller never learns the id and the
      // file is orphaned. Fall back to what was uploaded.
      let meta: Awaited<ReturnType<typeof readMeta>>;

      try {
        meta = await readMeta(id);
      } catch {
        meta = undefined;
      }

      return {
        contentType: meta?.contentType ?? normalized.contentType,
        ...(meta?.sha256 && { etag: meta.sha256 }),
        key: id,
        ...(meta?.lastModified !== undefined && {
          lastModified: meta.lastModified,
        }),
        size: meta?.size ?? blob.size,
      };
    },

    async url(key, urlOpts?: UrlOptions): Promise<string> {
      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "convex: `responseContentDisposition` is not supported. Convex serving URLs have no signature in which to bind a Content-Disposition override; serve untrusted content through your own HTTP action instead."
        );
      }

      let url: string | null;

      try {
        url = await storage.getUrl(key);
      } catch (error) {
        throw mapConvexError(error);
      }

      // Convex URLs do not expire while the file exists. `Files` refuses an
      // explicit `expiresIn` before reaching here; called directly, it's
      // ignored.
      if (url === null) {
        throw new FilesError("NotFound", `convex: not found: ${key}`);
      }

      return url;
    },
  };

  return adapter;
};
