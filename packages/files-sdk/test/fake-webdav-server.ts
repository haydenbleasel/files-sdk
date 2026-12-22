// An in-memory WebDAV server behind an injectable `webdav` client. Files are
// stored under their resolved remote paths; with the default root "/" a virtual
// key "docs/a.txt" maps to "/docs/a.txt".
import { Buffer } from "node:buffer";

import type { FileStat, WebDAVClient } from "webdav";

export const STABLE_MTIME = new Date("2024-01-02T03:04:05Z").getTime();
const STABLE_LASTMOD = new Date(STABLE_MTIME).toUTCString();

interface Entry {
  bytes: Uint8Array;
  type?: string;
}

export interface FakeWebdavServer {
  store: Map<string, Entry>;
  connect: () => WebDAVClient;
}

export const webdavError = (status: number, message: string): Error =>
  Object.assign(new Error(message), { status });

const parseRange = (
  headers: Record<string, string> | undefined,
  length: number
): { start: number; end: number } | undefined => {
  const raw = headers?.Range ?? headers?.range;

  if (!raw) {
    return;
  }

  const match = /bytes=(?<start>\d+)-(?<end>\d*)/u.exec(raw);

  if (!match?.groups) {
    return;
  }

  const start = Number(match.groups.start);
  const end = match.groups.end === "" ? length - 1 : Number(match.groups.end);

  return { end, start };
};

const dirPrefix = (dir: string): string =>
  dir === "/" ? "" : dir.replace(/^\//u, "").replace(/\/$/u, "");

export const toBytes = (data: unknown): Uint8Array => {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }

  if (ArrayBuffer.isView(data)) {
    const view = data as ArrayBufferView;

    return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
  }

  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }

  throw new Error("unexpected put payload");
};

const body = (bytes: Uint8Array): BodyInit => bytes as unknown as BodyInit;

export const makeFakeWebdavServer = (): FakeWebdavServer => {
  const store = new Map<string, Entry>();

  const connect = () =>
    ({
      async copyFile(from: string, to: string) {
        const entry = store.get(from);

        if (!entry) {
          throw webdavError(404, "Not Found");
        }

        store.set(to, { ...entry });

        return await Promise.resolve();
      },
      createDirectory(dir: string) {
        if (dir.includes("throwdir")) {
          // Exercises ensureParentDir's best-effort catch.
          return Promise.reject(webdavError(405, "Method Not Allowed"));
        }

        return Promise.resolve();
      },
      customRequest(
        remote: string,
        opts: {
          data?: unknown;
          headers?: Record<string, string>;
          method: string;
        }
      ) {
        // The adapter's upload: a PUT whose response it reads the status from.
        if (opts.method === "PUT") {
          store.set(remote, {
            bytes: toBytes(opts.data),
            ...(opts.headers?.["Content-Type"] && {
              type: opts.headers["Content-Type"],
            }),
          });

          return Promise.resolve(new Response(null, { status: 201 }));
        }

        if (opts.method === "DELETE") {
          if (remote.endsWith("boom.txt")) {
            return Promise.reject(webdavError(500, "Internal Server Error"));
          }

          if (!store.has(remote)) {
            return Promise.reject(webdavError(404, "Not Found"));
          }

          store.delete(remote);

          return Promise.resolve(new Response(null, { status: 204 }));
        }

        const entry = store.get(remote);

        if (!entry) {
          return Promise.reject(webdavError(404, "Not Found"));
        }

        if (remote.endsWith("empty-body.txt")) {
          return Promise.resolve(new Response(null, { status: 200 }));
        }

        if (remote.endsWith("no-length.txt")) {
          // Streaming (chunked) body with no Content-Length or Last-Modified
          // header; a Range is still honored.
          const slice = parseRange(opts.headers, entry.bytes.length);

          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(
                slice
                  ? entry.bytes.subarray(slice.start, slice.end + 1)
                  : entry.bytes
              );
              c.close();
            },
          });

          return Promise.resolve(
            new Response(stream, {
              headers: { "content-type": entry.type ?? "text/plain" },
              status: slice ? 206 : 200,
            })
          );
        }

        const ignoresRange = remote.endsWith("no-range.txt");

        const range = ignoresRange
          ? undefined
          : parseRange(opts.headers, entry.bytes.length);

        const bytes = range
          ? entry.bytes.subarray(range.start, range.end + 1)
          : entry.bytes;

        return Promise.resolve(
          new Response(body(bytes), {
            headers: {
              "content-length": String(bytes.length),
              "content-type": entry.type ?? "application/octet-stream",
              "last-modified": STABLE_LASTMOD,
            },
            status: range ? 206 : 200,
          })
        );
      },
      getDirectoryContents(dir: string) {
        const prefix = dirPrefix(dir);
        const children = new Map<string, "directory" | "file">();

        for (const key of store.keys()) {
          const rel = key.replace(/^\//u, "");

          if (prefix && !rel.startsWith(`${prefix}/`)) {
            continue;
          }

          const rest = prefix ? rel.slice(prefix.length + 1) : rel;
          const slash = rest.indexOf("/");
          children.set(
            slash === -1 ? rest : rest.slice(0, slash),
            slash === -1 ? "file" : "directory"
          );
        }

        const entries: FileStat[] = [...children].map(([basename, type]) => {
          const remote = prefix ? `/${prefix}/${basename}` : `/${basename}`;
          const entry = store.get(remote);

          return {
            basename,
            etag: null,
            filename: remote,
            lastmod: STABLE_LASTMOD,
            ...(type === "file" && entry?.type && { mime: entry.type }),
            size: type === "file" ? (entry?.bytes.length ?? 0) : 0,
            type,
          };
        });

        return Promise.resolve(entries);
      },
      getFileContents(
        remote: string,
        opts: { details?: boolean; headers?: Record<string, string> }
      ) {
        const entry = store.get(remote);

        if (!entry) {
          return Promise.reject(webdavError(404, "Not Found"));
        }

        const ignoresRange = remote.endsWith("no-range.txt");

        const range = ignoresRange
          ? undefined
          : parseRange(opts.headers, entry.bytes.length);

        const bytes = range
          ? entry.bytes.subarray(range.start, range.end + 1)
          : entry.bytes;

        const rangeRequested = Boolean(
          parseRange(opts.headers, entry.bytes.length)
        );

        // The adapter always reads with `details: true`.
        return Promise.resolve({
          data: Buffer.from(bytes),
          headers: {
            "content-type": entry.type ?? "application/octet-stream",
            "last-modified": STABLE_LASTMOD,
          },
          status: rangeRequested && !ignoresRange ? 206 : 200,
          statusText: "OK",
        });
      },
      moveFile(from: string, to: string) {
        const entry = store.get(from);

        if (entry) {
          store.set(to, entry);
          store.delete(from);
        }

        return Promise.resolve();
      },
      stat(remote: string) {
        const entry = store.get(remote);

        if (entry) {
          return Promise.resolve<FileStat>({
            basename: remote.split("/").pop() ?? remote,
            etag: null,
            filename: remote,
            lastmod: STABLE_LASTMOD,
            ...(entry.type && { mime: entry.type }),
            size: entry.bytes.length,
            type: "file",
          });
        }

        // A path that's a prefix of stored keys is a directory.
        for (const key of store.keys()) {
          if (key.startsWith(`${remote}/`)) {
            return Promise.resolve<FileStat>({
              basename: remote.split("/").pop() ?? remote,
              etag: null,
              filename: remote,
              lastmod: STABLE_LASTMOD,
              size: 0,
              type: "directory",
            });
          }
        }

        return Promise.reject(webdavError(404, "Not Found"));
      },
    }) as unknown as WebDAVClient;

  return { connect, store };
};
