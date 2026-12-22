import { beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import type { FileStat, WebDAVClient } from "webdav";

import { Files, FilesError } from "../src/index.js";
import { mapWebdavError, webdav } from "../src/webdav/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";

const STABLE_MTIME = new Date("2024-01-02T03:04:05Z").getTime();
const STABLE_LASTMOD = new Date(STABLE_MTIME).toUTCString();

interface Entry {
  bytes: Uint8Array;
  type?: string;
}

// In-memory WebDAV store backing an injected client. Keys are the resolved
// remote paths; with the default root "/" a virtual key "docs/a.txt" maps to
// "/docs/a.txt".
let store: Map<string, Entry>;

const webdavError = (status: number, message: string): Error =>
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

const toBytes = (data: unknown): Uint8Array => {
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

const makeFakeClient = () =>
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
      opts: { data?: unknown; headers?: Record<string, string>; method: string }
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

const newFiles = (opts?: { publicBaseUrl?: string }) =>
  new Files({ adapter: webdav({ client: makeFakeClient(), ...opts }) });

beforeEach(() => {
  store = new Map();
});

describe("webdav adapter", () => {
  test("upload then download round-trips text", async () => {
    const files = newFiles();
    const result = await files.upload("docs/a.txt", "hello");
    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    const got = await files.download("docs/a.txt");
    expect(await got.text()).toBe("hello");
    expect(got.size).toBe(5);
  });

  test("upload round-trips the content type via the stored header", async () => {
    const files = newFiles();
    await files.upload("report.csv", "a,b,c", { contentType: "text/csv" });
    const got = await files.download("report.csv");
    expect(got.type).toBe("text/csv");
    const meta = await files.head("report.csv");
    expect(meta.contentType).toBe("text/csv");
  });

  test("head returns plain metadata with no body", async () => {
    const files = newFiles();
    await files.upload("a.bin", new Uint8Array([1, 2, 3]));
    const meta = await files.head("a.bin");
    expect(meta).toEqual({
      contentType: "application/octet-stream",
      key: "a.bin",
      lastModified: STABLE_MTIME,
      size: 3,
    });
  });

  test("download streams when as=stream", async () => {
    const files = newFiles();
    await files.upload("s.txt", "streamed");
    const got = await files.download("s.txt", { as: "stream" });
    expect(await got.text()).toBe("streamed");
    expect(got.size).toBe(8);
    expect(got.lastModified).toBe(STABLE_MTIME);
  });

  test("exists reflects presence", async () => {
    const files = newFiles();
    await files.upload("here.txt", "x");
    expect(await files.exists("here.txt")).toBe(true);
    expect(await files.exists("missing.txt")).toBe(false);
  });

  test("delete is idempotent", async () => {
    const files = newFiles();
    await files.upload("gone.txt", "x");
    await files.delete("gone.txt");
    await files.delete("gone.txt");
    expect(await files.exists("gone.txt")).toBe(false);
  });

  test("delete rethrows a non-NotFound error", async () => {
    const files = newFiles();
    await files.upload("boom.txt", "x");
    await expect(files.delete("boom.txt")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("download of a missing key throws NotFound", async () => {
    const files = newFiles();
    await expect(files.download("nope.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("copy duplicates an object server-side", async () => {
    const files = newFiles();
    await files.upload("src.txt", "payload");
    await files.copy("src.txt", "dst/copy.txt");
    const copied = await files.download("dst/copy.txt");
    expect(await copied.text()).toBe("payload");
    expect(await files.exists("src.txt")).toBe(true);
  });

  test("copy of a missing source throws NotFound", async () => {
    const files = newFiles();
    await expect(files.copy("missing.txt", "dst.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("move renames natively into a new folder", async () => {
    const files = newFiles();
    await files.upload("src.txt", "payload");
    await files.move("src.txt", "moved/dest.txt");
    expect(await files.exists("src.txt")).toBe(false);
    const moved = await files.download("moved/dest.txt");
    expect(await moved.text()).toBe("payload");
  });

  test("upload to a folder whose MKCOL fails still succeeds", async () => {
    // ensureParentDir swallows the createDirectory error; the PUT lands.
    const files = newFiles();
    const result = await files.upload("throwdir/x.txt", "ok");
    expect(result.size).toBe(2);
    const got = await files.download("throwdir/x.txt");
    expect(await got.text()).toBe("ok");
  });

  test("download honors a bounded byte range (buffer path)", async () => {
    const files = newFiles();
    await files.upload("r.txt", "0123456789");
    const part = await files.download("r.txt", { range: { end: 5, start: 2 } });
    expect(await part.text()).toBe("2345");
    expect(part.size).toBe(4);
  });

  test("download honors an open-ended range as a stream", async () => {
    const files = newFiles();
    await files.upload("r.txt", "0123456789");

    const part = await files.download("r.txt", {
      as: "stream",
      range: { start: 4 },
    });

    expect(await part.text()).toBe("456789");
    expect(part.size).toBe(6);
  });

  test("a server that ignores Range throws (buffer path)", async () => {
    const files = newFiles();
    await files.upload("no-range.txt", "0123456789");
    await expect(
      files.download("no-range.txt", { range: { end: 3, start: 0 } })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("a server that ignores Range throws (stream path)", async () => {
    const files = newFiles();
    await files.upload("no-range.txt", "0123456789");
    await expect(
      files.download("no-range.txt", { as: "stream", range: { start: 0 } })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("a server that ignores Range has its full-object response cancelled (stream path)", async () => {
    let cancelled = false;

    const client = {
      ...makeFakeClient(),
      customRequest: () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
              pull(controller) {
                controller.enqueue(new Uint8Array(1024));
              },
            }),
            { headers: { "content-length": "1048576" }, status: 200 }
          )
        ),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(
      files.download("big.bin", { as: "stream", range: { start: 0 } })
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    expect(cancelled).toBe(true);
  });

  test("a stream response without a body throws", async () => {
    const files = newFiles();
    await files.upload("empty-body.txt", "x");
    await expect(
      files.download("empty-body.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("a stream response without content-length takes its size from PROPFIND", async () => {
    // A chunked GET carries no Content-Length; reporting size 0 for a
    // non-empty file misled consumers that size buffers or set headers.
    const files = newFiles();
    await files.upload("no-length.txt", "hello");
    const got = await files.download("no-length.txt", { as: "stream" });
    expect(got.size).toBe(5);
    expect(got.lastModified).toBeUndefined();
    expect(await got.text()).toBe("hello");
  });

  test("a ranged stream without content-length sizes the slice from PROPFIND", async () => {
    const files = newFiles();
    await files.upload("no-length.txt", "0123456789");

    const got = await files.download("no-length.txt", {
      as: "stream",
      range: { end: 5, start: 2 },
    });

    expect(got.size).toBe(4);
    expect(await got.text()).toBe("2345");
  });

  test("a failed size lookup cancels the chunked body and throws", async () => {
    let cancelled = false;

    const client = {
      customRequest() {
        return Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
            }),
            { status: 200 }
          )
        );
      },
      stat() {
        return Promise.reject(webdavError(403, "Forbidden"));
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(cancelled).toBe(true);
  });

  test("list walks recursively, paginates, and filters by prefix", async () => {
    const files = newFiles();
    await files.upload("a.txt", "1");
    await files.upload("nested/b.txt", "2");
    await files.upload("nested/c.txt", "3");

    const first = await files.list({ limit: 2 });
    expect(first.items.map((i) => i.key)).toEqual(["a.txt", "nested/b.txt"]);
    expect(first.cursor).toBe("nested/b.txt");
    const second = await files.list({ cursor: first.cursor, limit: 2 });
    expect(second.items.map((i) => i.key)).toEqual(["nested/c.txt"]);
    expect(second.cursor).toBeUndefined();

    const docs = await files.list({ prefix: "nested/" });
    expect(docs.items.map((i) => i.key)).toEqual([
      "nested/b.txt",
      "nested/c.txt",
    ]);
    expect(docs.items[0]?.lastModified).toBe(STABLE_MTIME);
  });

  test("a delimiter collapses subdirectories into common prefixes", async () => {
    const files = newFiles();
    await files.upload("a/1.txt", "1");
    await files.upload("a/b/2.txt", "2");
    await files.upload("a/c/3.txt", "3");
    const result = await files.list({ delimiter: "/", prefix: "a/" });
    expect(result.items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(result.prefixes).toEqual(["a/b/", "a/c/"]);
  });

  test("keys that escape the root are rejected", async () => {
    const files = newFiles();
    await expect(files.upload("../escape.txt", "x")).rejects.toMatchObject({
      code: "Invalid",
    });
    await expect(files.download("../escape.txt")).rejects.toMatchObject({
      code: "Invalid",
    });
  });

  test("metadata and cacheControl on upload throw", async () => {
    const files = newFiles();
    await expect(
      files.upload("a.txt", "x", { metadata: { k: "v" } })
    ).rejects.toThrow(/metadata/iu);
    await expect(
      files.upload("a.txt", "x", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl/iu);
  });

  test("uploading a non-tight typed-array view copies to a clean buffer", async () => {
    const files = newFiles();
    // A subarray whose byteOffset is non-zero exercises the slice path.
    const view = new Uint8Array([9, 1, 2, 3, 9]).subarray(1, 4);
    const result = await files.upload("view.bin", view);
    expect(result.size).toBe(3);
    const got = await files.download("view.bin");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3])
    );
  });

  test("uploading a ReadableStream buffers and looks up the size", async () => {
    const files = newFiles();

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("streamy"));
        c.close();
      },
    });

    const result = await files.upload("s.bin", stream);
    expect(result.size).toBe(7);
    const got = await files.download("s.bin");
    expect(await got.text()).toBe("streamy");
  });

  test("url requires publicBaseUrl, else throws", async () => {
    const files = newFiles();
    await expect(files.url("a.txt")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/publicBaseUrl/iu),
    });

    const withBase = newFiles({ publicBaseUrl: "https://cdn.example.com" });
    expect(await withBase.url("dir/a.txt")).toBe(
      "https://cdn.example.com/dir/a.txt"
    );
    await expect(
      withBase.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/responseContentDisposition/iu),
    });
    await expectDispositionRefusal(
      withBase.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("url refuses expiresIn: the publicBaseUrl front URL is permanent", async () => {
    const withBase = newFiles({ publicBaseUrl: "https://cdn.example.com" });
    await expect(
      withBase.url("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/expiresIn/u),
    });
  });

  test("responseContentDisposition without publicBaseUrl throws", async () => {
    const files = newFiles();
    await expect(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/publicBaseUrl/iu),
    });
    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("signedUploadUrl is not supported", async () => {
    const files = newFiles();
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/not supported/iu),
    });
  });

  test("declares its capabilities", () => {
    for (const publicBaseUrl of [undefined, "https://cdn.example.com"]) {
      const caps = newFiles(
        publicBaseUrl === undefined ? undefined : { publicBaseUrl }
      ).capabilities;

      expect(caps.cacheControl).toBe(false);
      expect(caps.delimiter).toBe("any");
      expect(caps.metadata).toBe(false);
      expect(caps.rangeRead).toBe(true);
      expect(caps.resumable).toBe(false);
      // COPY runs server-side.
      expect(caps.serverSideCopy).toBe(true);
      expect(caps.signedUpload).toEqual({
        contentType: false,
        maxSize: false,
        supported: false,
      });
      // A `publicBaseUrl` front URL is permanent, not signed.
      expect(caps.signedUrl).toEqual({
        contentType: false,
        disposition: false,
        expiry: "none",
        supported: false,
      });
      expect(caps.publicUrl).toBe(publicBaseUrl !== undefined);
      expect(caps.uploadProgress).toBe(false);
    }
  });

  test("raw exposes the injected client and root", () => {
    const client = makeFakeClient();
    const adapter = webdav({ client, root: "/uploads" });
    expect(adapter.raw).toBe(client);
    expect(adapter.name).toBe("webdav");
    expect(adapter.root).toBe("/uploads");
  });
});

// Wraps the fake so the test can see which mutating requests went out.
const trackedClient = () => {
  const client = makeFakeClient();
  const calls: string[] = [];
  const { copyFile, customRequest, moveFile } = client;
  client.customRequest = ((remote: string, opts: { method: string }) => {
    if (opts.method === "DELETE") {
      calls.push(`DELETE ${remote}`);
    }

    return customRequest.call(client, remote, opts);
  }) as WebDAVClient["customRequest"];
  client.copyFile = ((from: string, to: string) => {
    calls.push(`COPY ${from} ${to}`);

    return copyFile.call(client, from, to);
  }) as WebDAVClient["copyFile"];
  client.moveFile = ((from: string, to: string) => {
    calls.push(`MOVE ${from} ${to}`);

    return moveFile.call(client, from, to);
  }) as WebDAVClient["moveFile"];

  return { calls, files: new Files({ adapter: webdav({ client }) }) };
};

describe("webdav collections are not objects", () => {
  test("delete of a collection's key is a no-op, never a recursive DELETE", async () => {
    const { calls, files } = trackedClient();
    await files.upload("photos/a.jpg", "a");
    await files.delete("photos");
    await expect(files.delete("photos/")).rejects.toMatchObject({
      code: "Invalid",
    });
    expect(calls).toEqual([]);
    expect(await files.exists("photos/a.jpg")).toBe(true);

    // The file itself is what a DELETE goes out for.
    await files.delete("photos/a.jpg");
    expect(calls).toEqual(["DELETE /photos/a.jpg"]);
    expect(await files.exists("photos/a.jpg")).toBe(false);
  });

  test("delete of a missing key skips the DELETE", async () => {
    const { calls, files } = trackedClient();
    await files.delete("never.txt");
    expect(calls).toEqual([]);
  });

  test("delete of a file removed between the stat and the DELETE is a no-op", async () => {
    const client = {
      customRequest: () => Promise.reject(webdavError(404, "Not Found")),
      stat: () => Promise.resolve({ type: "file" }),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.delete("a.txt")).resolves.toBeUndefined();
  });

  test("download reads an ArrayBuffer payload and infers a missing content type", async () => {
    const client = {
      getFileContents: () =>
        Promise.resolve({
          data: new TextEncoder().encode("{}").buffer,
          headers: {},
          status: 200,
        }),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    const file = await files.download("data.json");
    expect(await file.text()).toBe("{}");
    expect(file.contentType).toBe("application/json");
    expect(file.size).toBe(2);
    expect(file.lastModified).toBeUndefined();
  });

  test("upload maps a rejected PUT", async () => {
    const client = {
      customRequest: () => Promise.reject(webdavError(403, "Forbidden")),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("upload sends the PUT putFileContents would", async () => {
    const requests: {
      data?: unknown;
      headers?: Record<string, string>;
      method: string;
      remote: string;
    }[] = [];

    const client = {
      createDirectory: () => Promise.resolve(),
      customRequest(remote: string, opts: (typeof requests)[number]) {
        requests.push({ ...opts, remote });

        return Promise.resolve(new Response(null, { status: 204 }));
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await files.upload("docs/a.txt", "héllo", { contentType: "text/plain" });

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      headers: { "Content-Length": "6", "Content-Type": "text/plain" },
      method: "PUT",
      remote: "/docs/a.txt",
    });
    // An ArrayBuffer with no slack: the library JSON-encodes any other object.
    expect(requests[0]?.data).toBeInstanceOf(ArrayBuffer);
    expect(new TextDecoder().decode(toBytes(requests[0]?.data))).toBe("héllo");
  });

  test("delete surfaces a non-NotFound stat error", async () => {
    const client = {
      stat: () => Promise.reject(webdavError(403, "Forbidden")),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("copy and move refuse a collection source as NotFound", async () => {
    const { calls, files } = trackedClient();
    await files.upload("photos/a.jpg", "a");
    await expect(files.copy("photos", "backup")).rejects.toMatchObject({
      code: "NotFound",
      message: expect.stringContaining("collection"),
    });
    await expect(files.move("photos", "backup")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(calls).toEqual([]);
  });

  test("copy and move refuse a collection destination as Conflict", async () => {
    const { calls, files } = trackedClient();
    await files.upload("a.txt", "a");
    await files.upload("photos/b.jpg", "b");
    await expect(files.copy("a.txt", "photos")).rejects.toMatchObject({
      code: "Conflict",
    });
    await expect(files.move("a.txt", "photos")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(calls).toEqual([]);
    expect(await files.exists("photos/b.jpg")).toBe(true);
  });

  test("copy and move onto an existing file overwrite it", async () => {
    const { files } = trackedClient();
    await files.upload("a.txt", "new");
    await files.upload("b.txt", "old");
    await files.copy("a.txt", "b.txt");
    const copied = await files.download("b.txt");
    expect(await copied.text()).toBe("new");
    await files.upload("c.txt", "newer");
    await files.move("c.txt", "b.txt");
    const moved = await files.download("b.txt");
    expect(await moved.text()).toBe("newer");
  });
});

// `webdav` before 5.12 resolves with a 401 instead of throwing it once Digest
// auth is in play; these clients answer the way those versions do.
describe("webdav refuses a 401 the client hands back (webdav < 5.12, Digest auth)", () => {
  const UNAUTHORIZED_PAGE = "<html><body>401 Unauthorized</body></html>";

  test("upload rejects instead of reporting a stored file", async () => {
    const client = {
      createDirectory: () => Promise.resolve(),
      customRequest: () =>
        Promise.resolve(
          new Response(UNAUTHORIZED_PAGE, {
            status: 401,
            statusText: "Unauthorized",
          })
        ),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Unauthorized",
      message: expect.stringContaining("401 Unauthorized"),
    });
  });

  test("delete rejects instead of reporting the file gone", async () => {
    const requests: string[] = [];

    const client = {
      customRequest(remote: string, opts: { method: string }) {
        requests.push(`${opts.method} ${remote}`);

        return Promise.resolve(
          new Response(UNAUTHORIZED_PAGE, {
            status: 401,
            statusText: "Unauthorized",
          })
        );
      },
      stat: () => Promise.resolve({ type: "file" }),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    expect(requests).toEqual(["DELETE /a.txt"]);
  });

  test("download rejects instead of returning the error page as the file", async () => {
    const client = {
      getFileContents: () =>
        Promise.resolve({
          data: Buffer.from(UNAUTHORIZED_PAGE),
          headers: { "content-type": "text/html" },
          status: 401,
          statusText: "Unauthorized",
        }),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(files.download("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
      message: expect.stringContaining("401 Unauthorized"),
    });
  });

  test("a streamed download rejects and releases the error page's body", async () => {
    let cancelled = false;

    const client = {
      customRequest: () =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled = true;
              },
              pull(controller) {
                controller.enqueue(new TextEncoder().encode(UNAUTHORIZED_PAGE));
              },
            }),
            {
              headers: { "content-length": String(UNAUTHORIZED_PAGE.length) },
              status: 401,
              statusText: "Unauthorized",
            }
          )
        ),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(cancelled).toBe(true);
  });

  test("a streamed download rejects a bodiless 401 as Unauthorized too", async () => {
    const client = {
      customRequest: () =>
        Promise.resolve(
          new Response(null, { status: 401, statusText: "Unauthorized" })
        ),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }), retries: 0 });
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Unauthorized" });
  });
});

describe("webdav edge cases (injected client)", () => {
  test("head on a directory throws NotFound", async () => {
    const files = newFiles();
    await files.upload("dir/child.txt", "x");
    await expect(files.head("dir")).rejects.toMatchObject({ code: "NotFound" });
  });

  test("exists on a directory returns false", async () => {
    const files = newFiles();
    await files.upload("dir/child.txt", "x");
    expect(await files.exists("dir")).toBe(false);
  });

  test("head falls back to the key extension when the server sends no mime", async () => {
    const client = {
      stat() {
        return Promise.resolve({
          basename: "a.json",
          etag: null,
          filename: "/a.json",
          lastmod: "not-a-real-date",
          size: 2,
          type: "file",
        } as FileStat);
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    const meta = await files.head("a.json");
    expect(meta.contentType).toBe("application/json");
    expect(meta.lastModified).toBeUndefined();
  });

  test("list of a missing root returns an empty page", async () => {
    const client = {
      getDirectoryContents() {
        return Promise.reject(webdavError(404, "Not Found"));
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    const result = await files.list();
    expect(result.items).toEqual([]);
    expect(result.cursor).toBeUndefined();
  });

  test("list skips a subcollection that vanished mid-walk", async () => {
    // A 404 on a nested collection must not wipe out the whole listing —
    // only a missing root lists as empty.
    const client = makeFakeClient();
    const realList = client.getDirectoryContents.bind(client);
    client.getDirectoryContents = ((dir: string) =>
      dir === "/gone"
        ? Promise.reject(webdavError(404, "Not Found"))
        : realList(dir)) as WebDAVClient["getDirectoryContents"];
    store.set("/a.txt", { bytes: new TextEncoder().encode("1") });
    store.set("/gone/b.txt", { bytes: new TextEncoder().encode("2") });
    store.set("/kept/c.txt", { bytes: new TextEncoder().encode("3") });
    const files = new Files({ adapter: webdav({ client }) });
    const result = await files.list();
    expect(result.items.map((i) => i.key)).toEqual(["a.txt", "kept/c.txt"]);
  });

  test("list rethrows a nested non-NotFound error", async () => {
    const client = makeFakeClient();
    const realList = client.getDirectoryContents.bind(client);
    client.getDirectoryContents = ((dir: string) =>
      dir === "/nested"
        ? Promise.reject(webdavError(403, "Forbidden"))
        : realList(dir)) as WebDAVClient["getDirectoryContents"];
    store.set("/nested/b.txt", { bytes: new TextEncoder().encode("2") });
    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.list()).rejects.toMatchObject({ code: "Unauthorized" });
  });

  test("list rethrows a non-NotFound walk error", async () => {
    const client = {
      getDirectoryContents() {
        return Promise.reject(webdavError(403, "Forbidden"));
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.list()).rejects.toMatchObject({ code: "Unauthorized" });
  });

  test("download (stream) wraps a Node Readable body from node-fetch", async () => {
    // Under Node the `webdav` package uses node-fetch, whose Response body is
    // a Node Readable (no `getReader`) rather than a web stream.
    const client = {
      customRequest() {
        return Promise.resolve({
          body: Readable.from([Buffer.from("node body")]),
          headers: new Headers({
            "content-length": "9",
            "content-type": "text/plain",
          }),
          status: 200,
        });
      },
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    const got = await files.download("n.txt", { as: "stream" });
    expect(got.size).toBe(9);
    const stream = got.stream();
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(await new Response(stream).text()).toBe("node body");
  });

  test("move maps a provider error", async () => {
    const client = {
      createDirectory: () => Promise.resolve(),
      moveFile: () => Promise.reject(webdavError(507, "Insufficient Storage")),
      stat: (remote: string) =>
        remote === "/a.txt"
          ? Promise.resolve({ type: "file" })
          : Promise.reject(webdavError(404, "Not Found")),
    } as unknown as WebDAVClient;

    const files = new Files({ adapter: webdav({ client }) });
    await expect(files.move("a.txt", "b/c.txt")).rejects.toMatchObject({
      code: "Provider",
    });
  });
});

describe("webdav connection config", () => {
  test("constructs a client from baseUrl + credentials", () => {
    const adapter = webdav({
      authType: "digest",
      baseUrl: "https://dav.example.com/remote.php/dav",
      password: "p",
      username: "u",
    });

    expect(adapter.raw).toBeDefined();
    expect(adapter.root).toBe("/");
  });

  test("basic auth alias and default root", () => {
    const adapter = webdav({
      authType: "basic",
      baseUrl: "https://dav.example.com",
      username: "u",
    });

    expect(adapter.raw).toBeDefined();
  });

  test("infers auth from credentials when authType is omitted", () => {
    const adapter = webdav({
      baseUrl: "https://dav.example.com",
      password: "p",
      username: "u",
    });

    expect(adapter.raw).toBeDefined();
  });

  test("token auth uses the supplied OAuth token", () => {
    const adapter = webdav({
      authType: "token",
      baseUrl: "https://dav.example.com",
      token: { access_token: "abc", token_type: "Bearer" },
    });

    expect(adapter.raw).toBeDefined();
  });

  test("a token without authType sends token auth", () => {
    // The webdav library alone would infer AuthType.None here and send no
    // Authorization header at all.
    const adapter = webdav({
      baseUrl: "https://dav.example.com",
      token: { access_token: "abc", token_type: "Bearer" },
    });

    expect(adapter.raw.getHeaders()).toMatchObject({
      Authorization: "Bearer abc",
    });
  });

  test("an explicit authType still wins over a token", () => {
    const adapter = webdav({
      authType: "none",
      baseUrl: "https://dav.example.com",
      token: { access_token: "abc", token_type: "Bearer" },
    });

    expect(adapter.raw.getHeaders().Authorization).toBeUndefined();
  });

  test("reads WEBDAV_* env vars", () => {
    process.env.WEBDAV_URL = "https://dav.example.com";
    process.env.WEBDAV_USERNAME = "u";
    process.env.WEBDAV_PASSWORD = "p";
    process.env.WEBDAV_AUTH_TYPE = "digest";

    try {
      const adapter = webdav();
      expect(adapter.raw).toBeDefined();
    } finally {
      delete process.env.WEBDAV_URL;
      delete process.env.WEBDAV_USERNAME;
      delete process.env.WEBDAV_PASSWORD;
      delete process.env.WEBDAV_AUTH_TYPE;
    }
  });

  test("missing connection config throws at construction", () => {
    expect(() => webdav()).toThrow(/missing connection/iu);
    expect(() => webdav()).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("an unknown authType throws", () => {
    expect(() =>
      webdav({ authType: "nope" as never, baseUrl: "https://dav.example.com" })
    ).toThrow(/unknown authType/iu);
    expect(() =>
      webdav({ authType: "nope" as never, baseUrl: "https://dav.example.com" })
    ).toThrow(expect.objectContaining({ code: "Invalid" }));
  });
});

describe("mapWebdavError", () => {
  test("classifies HTTP status codes", () => {
    expect(mapWebdavError(webdavError(404, "x")).code).toBe("NotFound");
    expect(mapWebdavError(webdavError(401, "x")).code).toBe("Unauthorized");
    expect(mapWebdavError(webdavError(403, "x")).code).toBe("Unauthorized");
    expect(mapWebdavError(webdavError(409, "x")).code).toBe("Conflict");
    expect(mapWebdavError(webdavError(500, "x")).code).toBe("Provider");
    // A transport failure with no status falls through to Provider.
    expect(mapWebdavError(new Error("fetch failed")).code).toBe("Provider");
  });

  test("passes through an existing FilesError unchanged", () => {
    const err = new FilesError("NotFound", "x");
    expect(mapWebdavError(err)).toBe(err);
  });
});
