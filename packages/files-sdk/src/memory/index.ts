import type {
  Adapter,
  Body,
  FileInfo,
  ListResult,
  OffsetResumableDriver,
  ResumableUploadSession,
  SignedUpload,
  StoredFile,
  UploadResult,
} from "../index.js";
import { collectStream } from "../internal/core.js";
import { FilesError } from "../internal/errors.js";
import { isObject, isString } from "../internal/is.js";
import { md5Hex } from "../internal/md5.js";
import { throwIfAborted } from "../internal/retry.js";
import { createStoredFile } from "../internal/stored-file.js";
import { paginateHierarchy } from "../internal/walk-paginate.js";

/**
 * A value the {@link MemoryAdapterOptions.initial} seed accepts for one key.
 *
 * The constructor is synchronous, so a seed body must be convertible to bytes
 * without awaiting — that rules out `Blob`/`File` (their `arrayBuffer()` is
 * async) and `ReadableStream`. Seed those by calling `upload()` after
 * construction instead. The object form lets a fixture pin a `contentType` /
 * `metadata` / `cacheControl` the way an `upload()` call would.
 */
export type MemorySeed =
  | string
  | Uint8Array
  | ArrayBuffer
  | ArrayBufferView
  | {
      // oxlint-disable-next-line sonarjs/max-union-size -- a seed body may be any of the 4 byte-source shapes we accept.
      body: string | Uint8Array | ArrayBuffer | ArrayBufferView;
      contentType?: string;
      metadata?: Record<string, string>;
      cacheControl?: string;
    };

export interface MemoryAdapterOptions {
  /**
   * Keys to pre-populate the store with, useful for tests that need fixtures
   * present up front. Each value is a body (string or bytes) or an object that
   * also pins `contentType` / `metadata` / `cacheControl`. Bodies are copied
   * in, so later mutation of a passed buffer does not change the stored bytes.
   */
  initial?: Record<string, MemorySeed>;
}

/** One stored object: its bytes plus the metadata reads round-trip. */
export interface MemoryEntry {
  bytes: Uint8Array;
  contentType: string;
  metadata?: Record<string, string>;
  cacheControl?: string;
  etag: string;
  lastModified: number;
}

/**
 * One change to the store, as the memory adapter reports it to
 * {@link MemoryAdapter.subscribe} listeners: its native bucket notification,
 * the way S3 or R2 emit theirs. `files-sdk/events` turns it into a
 * `FileEvent`, so event handlers can be tested with no provider setup.
 */
export interface MemoryNotification {
  type: "created" | "deleted";
  key: string;
  size?: number;
  etag?: string;
  contentType?: string;
  /** ms since the epoch. */
  time: number;
  /** Increases by one per notification from this adapter; unique within it. */
  sequence: number;
}

/**
 * The `raw` escape hatch is the backing `Map`, so callers can inspect or reset
 * the store directly in tests — `adapter.raw.clear()`, `adapter.raw.size`, etc.
 * Changes made through `raw` bypass {@link MemoryAdapter.subscribe}.
 *
 * `move` is narrowed to required: the adapter always re-keys natively (no
 * copy+delete fallback), so callers can rely on it without an optional guard.
 */
export type MemoryAdapter = Adapter<Map<string, MemoryEntry>> &
  Required<Pick<Adapter<Map<string, MemoryEntry>>, "move">> & {
    /**
     * Listen for every object this adapter creates (upload, copy, move
     * destination, resumable completion) or deletes (delete or move source of
     * a key that existed). Listeners run synchronously after the change, and a
     * throwing listener never fails the write. Returns an unsubscribe function.
     */
    subscribe: (listener: (change: MemoryNotification) => void) => () => void;
  };

// Content-derived ETag: the MD5 of the bytes, quoted, matching S3's ETag for a
// single-part upload of the same body. Identical bytes keep the
// same ETag (re-uploads, copies), and changed bytes get a new one, so `sync()`
// and `If-Range` can trust it. The pure-JS digest keeps the adapter isomorphic
// (no `node:crypto`) and synchronous, which the constructor's seeds need.
const contentEtag = (bytes: Uint8Array): string => `"${md5Hex(bytes)}"`;

const textEncoder = new TextEncoder();

/** The rich object form of a seed value, narrowed away from the bytes forms. */
type SeedObject = Exclude<
  MemorySeed,
  string | Uint8Array | ArrayBuffer | ArrayBufferView
>;

const isSeedObject = (seed: MemorySeed): seed is SeedObject =>
  typeof seed === "object" &&
  !(seed instanceof Uint8Array) &&
  !(seed instanceof ArrayBuffer) &&
  !ArrayBuffer.isView(seed);

const inferContentType = (body: Body, override?: string): string => {
  if (override) {
    return override;
  }

  if (isString(body)) {
    return "text/plain; charset=utf-8";
  }

  if (body instanceof Blob && body.type) {
    return body.type;
  }

  return "application/octet-stream";
};

// Bytes-shaped seed values convert synchronously; the constructor cannot await.
const seedBytes = (
  // oxlint-disable-next-line sonarjs/max-union-size -- a seed body may be any of the 4 byte-source shapes we accept.
  body: string | Uint8Array | ArrayBuffer | ArrayBufferView
): Uint8Array => {
  if (isString(body)) {
    return textEncoder.encode(body);
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
};

const bodyToBytes = async (
  body: Body,
  signal?: AbortSignal
): Promise<Uint8Array> => {
  if (isString(body)) {
    return textEncoder.encode(body);
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  if (body instanceof Blob) {
    return new Uint8Array(await body.arrayBuffer());
  }

  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }

  // Under the caller's signal, so an abort or timeout cancels the stream
  // instead of reading it to the end.
  return await collectStream(body, signal);
};

// Only ever compares two distinct Map keys, so there is no "equal" result.
const compareKeys = (a: string, b: string): number => (a < b ? -1 : 1);

// Every memory operation is synchronous, but the Adapter contract is
// promise-returning. `defer` lifts a sync body into a promise so a thrown
// `FilesError` (e.g. a missing key) surfaces as a rejection, not a synchronous
// throw — matching how the cloud adapters reject.
const defer = <T>(fn: () => T): Promise<T> => {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(error);
  }
};

const toInfo = (key: string, entry: MemoryEntry): FileInfo => ({
  contentType: entry.contentType,
  etag: entry.etag,
  key,
  lastModified: entry.lastModified,
  // Clone on the way out too, so a caller mutating the returned metadata
  // can't reach back into the stored entry.
  ...(entry.metadata && { metadata: { ...entry.metadata } }),
  size: entry.bytes.byteLength,
});

const toStored = (key: string, entry: MemoryEntry): StoredFile =>
  createStoredFile(
    toInfo(key, entry),
    // Copy the bytes out as well. `arrayBuffer()` copies on its own, but
    // `stream()` enqueues the buffer it was given, so handing out the store's
    // own array would let a reader mutate a chunk and corrupt the stored
    // object without changing its etag.
    { data: new Uint8Array(entry.bytes), kind: "buffer" }
  );

interface PendingUpload {
  chunks: Uint8Array[];
  received: number;
}

const concatChunks = (chunks: Uint8Array[], total: number): Uint8Array => {
  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
};

const MEMORY_DEFAULT_CHUNK = 64 * 1024;

export const memory = (opts?: MemoryAdapterOptions): MemoryAdapter => {
  const store = new Map<string, MemoryEntry>();
  // In-flight resumable uploads, keyed by an upload id. Lives on the adapter
  // instance, so pause/resume works in-process; a new process (or instance)
  // has none, which is why `adopt()` rejects an unknown id.
  const pending = new Map<string, PendingUpload>();
  let uploadSeq = 0;
  const listeners = new Set<(change: MemoryNotification) => void>();
  let sequence = 0;

  const notify = (
    change: Omit<MemoryNotification, "sequence" | "time">
  ): void => {
    if (listeners.size === 0) {
      return;
    }

    sequence += 1;
    const full: MemoryNotification = { ...change, sequence, time: Date.now() };

    for (const listener of listeners) {
      try {
        listener(full);
      } catch {
        // A listener's failure is its own; the write already happened.
      }
    }
  };

  const created = (key: string, entry: MemoryEntry): void => {
    notify({
      contentType: entry.contentType,
      etag: entry.etag,
      key,
      size: entry.bytes.byteLength,
      type: "created",
    });
  };

  // Copy the body and metadata in so a later mutation of the caller's buffer or
  // metadata object can't reach into the store (and vice-versa on read) — value
  // semantics, like a real backend that owns its own bytes. `new Uint8Array(src)`
  // clones the buffer; metadata is shallow-cloned (its values are strings, so a
  // shallow copy is enough). Without the clone, `copy()` would alias the source's
  // metadata onto the destination.
  const put = (
    key: string,
    bytes: Uint8Array,
    contentType: string,
    meta?: { metadata?: Record<string, string>; cacheControl?: string }
  ): MemoryEntry => {
    const copy = new Uint8Array(bytes);

    const entry: MemoryEntry = {
      bytes: copy,
      contentType,
      etag: contentEtag(copy),
      lastModified: Date.now(),
      ...(meta?.metadata && { metadata: { ...meta.metadata } }),
      ...(meta?.cacheControl && { cacheControl: meta.cacheControl }),
    };

    store.set(key, entry);
    created(key, entry);

    return entry;
  };

  for (const [key, seed] of Object.entries(opts?.initial ?? {})) {
    if (isSeedObject(seed)) {
      put(
        key,
        seedBytes(seed.body),
        inferContentType(seed.body, seed.contentType),
        { cacheControl: seed.cacheControl, metadata: seed.metadata }
      );
    } else {
      put(key, seedBytes(seed), inferContentType(seed));
    }
  }

  const getOrThrow = (key: string): MemoryEntry => {
    const entry = store.get(key);

    if (!entry) {
      throw new FilesError("NotFound", `memory: not found: ${key}`);
    }

    return entry;
  };

  return {
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      // Its own change feed (`subscribe`).
      events: { format: "memory" },
      metadata: true,
      rangeRead: true,
      // `copy()` clones the in-memory entry — no body round-trip.
      serverSideCopy: true,
      // `url()` returns an opaque, non-fetchable `memory://` URL — there's no
      // server to sign against.
      signedUrl: { supported: false },
    },
    copy(from, to) {
      return defer(() => {
        const entry = getOrThrow(from);
        // Refresh lastModified (a fresh object at `to`), mirroring fs copy. The
        // etag is content-derived, so it lands identical to the source's.
        put(to, entry.bytes, entry.contentType, {
          cacheControl: entry.cacheControl,
          metadata: entry.metadata,
        });
      });
    },
    delete(key) {
      // Idempotent — deleting a missing key is a no-op, matching S3/fs.
      if (store.delete(key)) {
        notify({ key, type: "deleted" });
      }

      return Promise.resolve();
    },
    download(key, downloadOpts) {
      return defer(() => {
        const entry = getOrThrow(key);
        const range = downloadOpts?.range;

        if (!range) {
          return toStored(key, entry);
        }

        // `slice` copies just the requested window, so a reader can't reach
        // the stored bytes through `stream()` (see toStored). `end` is
        // inclusive, so +1.
        const sliced = entry.bytes.slice(
          range.start,
          range.end === undefined ? undefined : range.end + 1
        );

        return createStoredFile(
          {
            contentType: entry.contentType,
            etag: entry.etag,
            key,
            lastModified: entry.lastModified,
            // Cloned out, same as toInfo — see the note there.
            ...(entry.metadata && { metadata: { ...entry.metadata } }),
            size: sliced.byteLength,
          },
          { data: sliced, kind: "buffer" }
        );
      });
    },
    exists(key) {
      return Promise.resolve(store.has(key));
    },
    head(key) {
      return defer(() => toInfo(key, getOrThrow(key)));
    },
    list(options): Promise<ListResult> {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const cursor = options?.cursor;

      const sorted = [...store.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .toSorted(([a], [b]) => compareKeys(a, b));

      // Cursor is the last key of the previous page; resume at the first key
      // strictly greater. Same scheme as the fs adapter for consistent
      // pagination across both.
      if (options?.delimiter) {
        const page = paginateHierarchy(
          sorted.map(([key]) => key),
          {
            delimiter: options.delimiter,
            limit,
            ...(prefix && { prefix }),
            ...(cursor !== undefined && { cursor }),
          }
        );

        const pageKeys = new Set(page.items);

        return Promise.resolve({
          items: sorted.flatMap(([key, entry]) =>
            pageKeys.has(key) ? [toInfo(key, entry)] : []
          ),
          ...(page.cursor && { cursor: page.cursor }),
          ...(page.prefixes.length && { prefixes: page.prefixes }),
        });
      }

      const startIdx = cursor ? sorted.findIndex(([key]) => key > cursor) : 0;
      const start = startIdx === -1 ? sorted.length : startIdx;
      const slice = sorted.slice(start, start + limit);
      const lastKey = slice.at(-1)?.[0];
      const more = start + slice.length < sorted.length;

      return Promise.resolve({
        items: slice.map(([key, entry]) => toInfo(key, entry)),
        ...(more && lastKey && { cursor: lastKey }),
      });
    },
    move(from, to) {
      return defer(() => {
        const entry = getOrThrow(from);
        // Re-key in place — no byte round-trip, unlike the copy()+delete()
        // fallback the SDK would otherwise use. lastModified is preserved (the
        // bytes didn't change), mirroring fs move's rename of the sidecar.
        store.delete(from);
        store.set(to, entry);
        notify({ key: from, type: "deleted" });
        created(to, entry);
      });
    },
    name: "memory",
    raw: store,
    resumableUpload(key, resumableOpts): OffsetResumableDriver {
      let uploadId: string | undefined;
      let contentType = "application/octet-stream";

      const requirePending = (): PendingUpload => {
        const entry =
          uploadId === undefined ? undefined : pending.get(uploadId);

        if (!entry) {
          throw new FilesError(
            "Invalid",
            "memory: resumable session not found — memory uploads are in-process only and can't resume in a new instance."
          );
        }

        return entry;
      };

      return {
        adopt(session: ResumableUploadSession) {
          if (session.provider !== "memory") {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on a memory adapter.`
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
          uploadSeq += 1;
          uploadId = `mem-${uploadSeq}`;
          ({ contentType } = meta);
          pending.set(uploadId, { chunks: [], received: 0 });

          return Promise.resolve({
            contentType,
            key,
            provider: "memory",
            uploadId,
          });
        },
        complete(): Promise<UploadResult> {
          const entry = requirePending();
          const bytes = concatChunks(entry.chunks, entry.received);

          const stored = put(key, bytes, contentType, {
            cacheControl: resumableOpts.cacheControl,
            metadata: resumableOpts.metadata,
          });

          // SAFETY: `requirePending()` above throws unless a session was
          // begun or adopted, which is what sets `uploadId`.
          pending.delete(uploadId as string);

          return Promise.resolve({
            contentType,
            etag: stored.etag,
            key,
            lastModified: stored.lastModified,
            size: stored.bytes.byteLength,
          });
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
            : MEMORY_DEFAULT_CHUNK,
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
    signedUploadUrl(key, signOpts): Promise<SignedUpload> {
      // Not advertised (`capabilities.signedUpload` is unsupported), so the
      // gateway never presigns against memory. Called directly, it returns an
      // inert placeholder that reflects what it was given — gateway and client
      // tests use it to observe the sign-upload plumbing. Nothing can upload
      // to it. The key need not exist yet (this is an upload target).
      return Promise.resolve({
        headers: {
          ...(signOpts.contentType && { "Content-Type": signOpts.contentType }),
        },
        method: "PUT",
        url: `memory://${key}?expires=${signOpts.expiresIn}`,
      });
    },
    subscribe(listener) {
      listeners.add(listener);

      return () => {
        listeners.delete(listener);
      };
    },
    async upload(key, body, options) {
      const bytes = await bodyToBytes(body, options?.signal);
      // Nothing after this point is a request the signal could cancel, so
      // check it before the write: an upload the caller was told had been
      // aborted must not land.
      throwIfAborted(options?.signal);
      const contentType = inferContentType(body, options?.contentType);

      const entry = put(key, bytes, contentType, {
        cacheControl: options?.cacheControl,
        metadata: options?.metadata,
      });

      return {
        contentType,
        etag: entry.etag,
        key,
        lastModified: entry.lastModified,
        size: entry.bytes.byteLength,
      } satisfies UploadResult;
    },
    url(key, urlOpts): Promise<string> {
      return defer(() => {
        // No signer (`capabilities.signedUrl` is unsupported), so a memory://
        // URL can't expire. The Files wrapper refuses `expiresIn` before
        // reaching here; this covers direct adapter calls the same way.
        if (urlOpts?.expiresIn !== undefined) {
          throw new FilesError(
            "Unsupported",
            "memory: `expiresIn` is not supported. memory:// URLs have no signer, so they can't expire."
          );
        }

        // Surface a typo'd key the way a fetch against the URL would 404.
        getOrThrow(key);
        // Opaque, non-fetchable URL — there's no server backing the store. A
        // `responseContentDisposition` is reflected as a query param (nothing
        // enforces it) so gateway tests can observe the disposition a route
        // forces; the default call returns a clean `memory://${key}`.
        const disposition = urlOpts?.responseContentDisposition;

        return disposition
          ? `memory://${key}?${new URLSearchParams({ "response-content-disposition": disposition }).toString()}`
          : `memory://${key}`;
      });
    },
  };
};
