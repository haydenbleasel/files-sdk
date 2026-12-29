/**
 * An in-memory Netlify Blobs store: the `Store` methods `netlifyBlobs()` calls.
 */
export interface StoredEntry {
  data: Uint8Array;
  etag: string;
  metadata: Record<string, unknown>;
}

const toBytes = (data: string | ArrayBuffer | Blob): Promise<Uint8Array> => {
  if (typeof data === "string") {
    return Promise.resolve(new TextEncoder().encode(data));
  }

  if (data instanceof Blob) {
    return data.arrayBuffer().then((b) => new Uint8Array(b));
  }

  return Promise.resolve(new Uint8Array(data));
};

/** What the SDK's own `set()` refuses, with its messages. */
const assertAccepted = (
  key: string,
  metadata: Record<string, unknown> = {}
): void => {
  if (key.startsWith("/")) {
    throw new Error("Blob key must not start with forward slash (/).");
  }

  if (Buffer.byteLength(key) > 600) {
    throw new Error(
      "Blob key must be a sequence of Unicode characters whose UTF-8 encoding is at most 600 bytes long."
    );
  }

  const header = `netlify-blobs-metadatab64;${Buffer.from(JSON.stringify(metadata)).toString("base64")}`;

  if (header.length > 2048) {
    throw new Error("Metadata object exceeds the maximum size");
  }
};

type GetWithMetadataResult = {
  data: ArrayBuffer | ReadableStream<Uint8Array>;
  etag: string;
  metadata: Record<string, unknown>;
} | null;

// Page size for the paginated mock. Real Netlify uses ~1000; the mock keeps
// it small so tests can verify the adapter stops iterating once `limit` is
// satisfied without needing thousands of fixtures.
export const PAGE_SIZE = 2;

export const makeFakeNetlifyStore = () => {
  const backing = new Map<string, StoredEntry>();

  const state = { etags: 0, pagesYielded: 0 };

  const nextEtag = (): string => {
    state.etags += 1;

    return `"etag-${state.etags}"`;
  };

  const set = async (
    key: string,
    data: string | ArrayBuffer | Blob,
    opts?: { metadata?: Record<string, unknown> }
  ): Promise<{ etag: string; modified: true }> => {
    assertAccepted(key, opts?.metadata);
    const bytes = await toBytes(data);
    const etag = nextEtag();
    backing.set(key, {
      data: bytes,
      etag,
      metadata: opts?.metadata ?? {},
    });

    return { etag, modified: true };
  };

  const get = (
    key: string,
    opts?: { type?: "arrayBuffer" | "stream" | "text" | "json" | "blob" }
  ): Promise<unknown> => {
    const entry = backing.get(key);

    if (!entry) {
      return Promise.resolve(null);
    }

    const type = opts?.type ?? "text";

    if (type === "arrayBuffer") {
      return Promise.resolve(
        entry.data.buffer.slice(
          entry.data.byteOffset,
          entry.data.byteOffset + entry.data.byteLength
        )
      );
    }

    if (type === "stream") {
      return Promise.resolve(
        new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(entry.data);
            c.close();
          },
        })
      );
    }

    return Promise.resolve(new TextDecoder().decode(entry.data));
  };

  const getMetadata = (
    key: string
  ): Promise<{
    etag: string;
    metadata: Record<string, unknown>;
  } | null> => {
    const entry = backing.get(key);

    if (!entry) {
      return Promise.resolve(null);
    }

    return Promise.resolve({ etag: entry.etag, metadata: entry.metadata });
  };

  const getWithMetadata = (
    key: string,
    opts?: { type?: "arrayBuffer" | "stream" | "text" }
  ): Promise<GetWithMetadataResult> => {
    const entry = backing.get(key);

    if (!entry) {
      return Promise.resolve(null);
    }

    const type = opts?.type ?? "text";

    if (type === "stream") {
      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(entry.data);
          c.close();
        },
      });

      return Promise.resolve({
        data: stream,
        etag: entry.etag,
        metadata: entry.metadata,
      });
    }

    const ab = entry.data.buffer.slice(
      entry.data.byteOffset,
      entry.data.byteOffset + entry.data.byteLength
    ) as ArrayBuffer;

    return Promise.resolve({
      data: ab,
      etag: entry.etag,
      metadata: entry.metadata,
    });
  };

  const remove = (key: string): Promise<void> => {
    backing.delete(key);

    return Promise.resolve();
  };

  // Netlify folds everything below a folder into one `directories` entry.
  const listing = (prefix = "", folded = false) => {
    const blobs: { etag: string; key: string }[] = [];
    const directories = new Set<string>();

    for (const [key, entry] of backing) {
      if (!key.startsWith(prefix)) {
        continue;
      }

      const slash = folded ? key.indexOf("/", prefix.length) : -1;

      if (slash === -1) {
        blobs.push({ etag: entry.etag, key });
      } else {
        directories.add(key.slice(0, slash + 1));
      }
    }

    return { blobs, directories: [...directories] };
  };

  const list = (opts?: {
    prefix?: string;
    paginate?: boolean;
    directories?: boolean;
  }):
    | Promise<ReturnType<typeof listing>>
    | AsyncIterable<ReturnType<typeof listing>> => {
    const { blobs, directories } = listing(opts?.prefix, opts?.directories);

    if (!opts?.paginate) {
      return Promise.resolve({ blobs, directories });
    }

    return {
      async *[Symbol.asyncIterator]() {
        // An empty store still yields one (empty) page, as Netlify's does.
        for (let i = 0; i === 0 || i < blobs.length; i += PAGE_SIZE) {
          state.pagesYielded += 1;
          yield { blobs: blobs.slice(i, i + PAGE_SIZE), directories };
        }
      },
    };
  };

  const reset = (): void => {
    backing.clear();
    state.etags = 0;
    state.pagesYielded = 0;
  };

  return {
    backing,
    reset,
    state,
    store: { delete: remove, get, getMetadata, getWithMetadata, list, set },
  };
};
