// An in-memory R2 bucket with the Workers binding interface.

interface BindingEntry {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
  size: number;
}

const toBindingObject = ([k, v]: [string, BindingEntry]) => ({
  customMetadata: v.customMetadata,
  etag: v.etag,
  httpMetadata: v.httpMetadata,
  key: k,
  size: v.size,
  uploaded: v.uploaded,
});

export const fakeBinding = () => {
  const map = new Map<string, BindingEntry>();
  let counter = 0;

  const bucket = {
    // Like the real binding, takes one key or an array of keys per call.
    delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        map.delete(key);
      }

      return Promise.resolve();
    },
    get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      const entry = map.get(key);

      if (!entry) {
        return Promise.resolve(null);
      }

      // Honor the native range option: the body holds only the slice, while
      // `size` stays the full object size (as the real R2 binding reports).
      const range = opts?.range;
      const offset = range?.offset ?? 0;

      const slice = range
        ? entry.bytes.subarray(
            offset,
            range.length === undefined ? undefined : offset + range.length
          )
        : entry.bytes;

      return Promise.resolve({
        arrayBuffer: () =>
          Promise.resolve(
            slice.buffer.slice(
              slice.byteOffset,
              slice.byteOffset + slice.byteLength
            )
          ),
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(slice);
            c.close();
          },
        }),
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        text: () => Promise.resolve(new TextDecoder().decode(slice)),
        uploaded: entry.uploaded,
      });
    },
    head(key: string) {
      const entry = map.get(key);

      if (!entry) {
        return Promise.resolve(null);
      }

      return Promise.resolve({
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        uploaded: entry.uploaded,
      });
    },
    list(opts?: {
      prefix?: string;
      limit?: number;
      cursor?: string;
      delimiter?: string;
      include?: ("httpMetadata" | "customMetadata")[];
    }) {
      const prefix = opts?.prefix ?? "";

      const matched = [...map.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .toSorted(([a], [b]) => (a < b ? -1 : 1));

      // Like the real R2 binding, only expose the metadata fields the caller
      // asked for via `include` — list() omits both by default.
      const project = (entry: [string, BindingEntry]) => {
        const obj = toBindingObject(entry);

        return {
          ...obj,
          customMetadata: opts?.include?.includes("customMetadata")
            ? obj.customMetadata
            : undefined,
          httpMetadata: opts?.include?.includes("httpMetadata")
            ? obj.httpMetadata
            : undefined,
        };
      };

      if (opts?.delimiter) {
        const delim = opts.delimiter;
        const objects: ReturnType<typeof toBindingObject>[] = [];
        const delimited = new Set<string>();

        for (const entry of matched) {
          const rest = entry[0].slice(prefix.length);
          const idx = rest.indexOf(delim);

          if (idx === -1) {
            objects.push(project(entry));
          } else {
            delimited.add(prefix + rest.slice(0, idx + delim.length));
          }
        }

        return Promise.resolve({
          cursor: undefined,
          delimitedPrefixes: [...delimited],
          objects,
          truncated: false,
        });
      }

      const start = opts?.cursor
        ? matched.findIndex(([k]) => k === opts.cursor) + 1
        : 0;

      const page = matched.slice(start, start + (opts?.limit ?? 1000));
      const truncated = start + page.length < matched.length;

      return Promise.resolve({
        cursor: truncated ? page.at(-1)?.[0] : undefined,
        delimitedPrefixes: [],
        objects: page.map(project),
        truncated,
      });
    },
    async put(
      key: string,
      body: ArrayBuffer | string | ReadableStream<Uint8Array>,
      opts?: {
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
      }
    ) {
      let bytes: Uint8Array;

      if (typeof body === "string") {
        bytes = new TextEncoder().encode(body);
      } else if (body instanceof ReadableStream) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = body.getReader();

        while (true) {
          // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
          const { value, done } = await reader.read();

          if (done) {
            break;
          }

          if (value) {
            chunks.push(value);
            total += value.byteLength;
          }
        }

        bytes = new Uint8Array(total);
        let offset = 0;

        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      } else {
        bytes = new Uint8Array(body);
      }

      counter += 1;

      const entry = {
        bytes,
        customMetadata: opts?.customMetadata,
        etag: `etag-${counter}`,
        httpMetadata: opts?.httpMetadata,
        size: bytes.byteLength,
        uploaded: new Date(),
      };

      map.set(key, entry);

      return {
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        uploaded: entry.uploaded,
      };
    },
  };

  return { bucket, map };
};
