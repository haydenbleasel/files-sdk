/**
 * The storage behind the HTTP fakes (`fake-gcs-server`, `fake-azure-server`,
 * `fake-supabase-server`, `fake-vercel-blob-server`): objects by exact key,
 * listed in byte order. Each fake only translates its service's wire format.
 */
export interface StoredObject {
  bytes: Uint8Array;
  cacheControl?: string;
  contentType: string;
  etag: string;
  metadata?: Record<string, string>;
  modified: Date;
}

export interface Listing {
  /** The last key or prefix returned, when more follow. */
  next?: string;
  objects: [key: string, object: StoredObject][];
  prefixes: string[];
}

export interface ListQuery {
  /** Resume after this key or prefix: a previous page's `next`. */
  after?: string | null;
  delimiter?: string | null;
  limit?: number;
  prefix?: string | null;
}

const byBytes = (a: string, b: string): number =>
  Buffer.compare(Buffer.from(a), Buffer.from(b));

export const makeObjectStore = () => {
  const objects = new Map<string, StoredObject>();
  let writes = 0;

  const put = (
    key: string,
    object: Pick<StoredObject, "bytes" | "contentType"> & Partial<StoredObject>
  ): StoredObject => {
    writes += 1;

    const stored = {
      ...object,
      etag: `etag-${writes}`,
      modified: new Date("2026-01-01T00:00:00.000Z"),
    };

    objects.set(key, stored);

    return stored;
  };

  /** Folds everything past `delimiter` into prefixes, and counts both. */
  const list = ({
    after,
    delimiter,
    limit = 1000,
    prefix,
  }: ListQuery): Listing => {
    const start = prefix ?? "";
    const entries = new Map<string, StoredObject | undefined>();

    for (const key of [...objects.keys()].toSorted(byBytes)) {
      if (key.startsWith(start)) {
        const at = delimiter ? key.indexOf(delimiter, start.length) : -1;

        if (at === -1) {
          entries.set(key, objects.get(key));
        } else {
          entries.set(key.slice(0, at + 1), undefined);
        }
      }
    }

    const rest = [...entries].filter(
      ([name]) => !after || byBytes(name, after) > 0
    );

    const page = rest.slice(0, limit);
    const listing: Listing = { objects: [], prefixes: [] };

    for (const [name, object] of page) {
      if (object) {
        listing.objects.push([name, object]);
      } else {
        listing.prefixes.push(name);
      }
    }

    const next = rest.length > page.length ? page.at(-1)?.[0] : undefined;

    return { ...listing, ...(next !== undefined && { next }) };
  };

  return { list, objects, put };
};

export type ObjectStore = ReturnType<typeof makeObjectStore>;

/**
 * An object's bytes as an HTTP answer: 200, 206 for a `Range`, or 416 for one
 * that starts past the end.
 */
export const serveBytes = (
  { bytes, contentType }: StoredObject,
  range: string | null,
  headers: Record<string, string> = {}
): Response => {
  const match = /^bytes=(?<from>\d+)-(?<to>\d*)$/u.exec(range ?? "");
  const size = bytes.byteLength;
  const type = { "content-type": contentType };

  if (!match?.groups) {
    return new Response(bytes as BodyInit, {
      headers: { ...type, "content-length": String(size), ...headers },
    });
  }

  const from = Number(match.groups.from);

  if (from >= size) {
    return new Response("range not satisfiable", {
      headers: { "content-range": `bytes */${size}` },
      status: 416,
    });
  }

  const to = Math.min(Number(match.groups.to || size), size - 1);

  return new Response(bytes.subarray(from, to + 1) as BodyInit, {
    headers: {
      ...type,
      "content-length": String(to - from + 1),
      "content-range": `bytes ${from}-${to}/${size}`,
      ...headers,
    },
    status: 206,
  });
};

/** The parts of a `multipart/*` body, split on its declared boundary. */
export const splitMultipart = (
  bytes: Uint8Array,
  contentType: string
): { body: Uint8Array; headers: Headers }[] => {
  const boundary = /boundary="?(?<boundary>[^";]+)/u.exec(contentType)?.groups
    ?.boundary;

  const raw = Buffer.from(bytes);
  const marker = Buffer.from(`--${boundary}`);
  const parts: { body: Uint8Array; headers: Headers }[] = [];
  let from = raw.indexOf(marker) + marker.length;

  while (raw.subarray(from, from + 2).toString() === "\r\n") {
    const blank = raw.indexOf("\r\n\r\n", from);
    const end = raw.indexOf(marker, blank);
    const headers = new Headers();

    for (const line of raw
      .subarray(from, blank)
      .toString()
      .trim()
      .split("\r\n")) {
      const colon = line.indexOf(":");
      headers.append(line.slice(0, colon), line.slice(colon + 1).trim());
    }

    parts.push({ body: raw.subarray(blank + 4, end - 2), headers });
    from = end + marker.length;
  }

  return parts;
};
