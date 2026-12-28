import { beforeEach, describe, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import type { FileStat, WebDAVClient } from "webdav";

import { Files, FilesError } from "../src/index.js";
import { mapWebdavError, webdav } from "../src/webdav/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import {
  makeFakeWebdavServer,
  STABLE_MTIME,
  toBytes,
  webdavError,
} from "./fake-webdav-server.js";
import type { FakeWebdavServer } from "./fake-webdav-server.js";

let server: FakeWebdavServer;
let store: FakeWebdavServer["store"];

const makeFakeClient = (): WebDAVClient => server.connect();

// A server that knows only which collections exist, for the real client. It
// answers `orphanStatus` for a path whose parent collection is missing.
const serveCollections = (orphanStatus: number, existing: string[]) => {
  const collections = new Set(["/", ...existing]);
  const requests: string[] = [];

  const http = Bun.serve({
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      const target = pathname.replace(/(?<=.)\/$/u, "");
      requests.push(`${req.method} ${target}`);
      await req.arrayBuffer();

      if (!collections.has(target.slice(0, target.lastIndexOf("/")) || "/")) {
        return new Response(null, { status: orphanStatus });
      }

      if (req.method === "PROPFIND") {
        return collections.has(target)
          ? new Response(
              `<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"><d:response><d:href>${target}/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>`,
              { headers: { "content-type": "application/xml" }, status: 207 }
            )
          : new Response(null, { status: 404 });
      }

      if (req.method === "MKCOL") {
        collections.add(target);
      }

      return new Response(null, { status: 201 });
    },
    hostname: "127.0.0.1",
    port: 0,
  });

  return {
    [Symbol.asyncDispose]: () => http.stop(true),
    baseUrl: http.url.href,
    requests,
  };
};

const newFiles = (opts?: { publicBaseUrl?: string }) =>
  new Files({ adapter: webdav({ client: makeFakeClient(), ...opts }) });

beforeEach(() => {
  server = makeFakeWebdavServer();
  ({ store } = server);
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

  test("upload looks only at the parent folder when it's there", async () => {
    await using dav = serveCollections(404, ["/a", "/a/b", "/a/b/c"]);
    const files = new Files({ adapter: webdav({ baseUrl: dav.baseUrl }) });
    await files.upload("a/b/c/1.txt", "x");
    expect(dav.requests).toEqual(["PROPFIND /a/b/c", "PUT /a/b/c/1.txt"]);
  });

  test("upload creates the parent folders from wherever they stop", async () => {
    const folders = ["/a", "/a/b", "/a/b/c"];

    // How a server may answer for a folder whose own parent is missing.
    for (const orphanStatus of [404, 409]) {
      for (const [there] of folders.entries()) {
        // eslint-disable-next-line no-await-in-loop -- one server at a time
        await using dav = serveCollections(
          orphanStatus,
          folders.slice(0, there)
        );

        const files = new Files({
          adapter: webdav({ baseUrl: dav.baseUrl }),
          retries: 0,
        });

        // eslint-disable-next-line no-await-in-loop -- see above
        await files.upload("a/b/c/1.txt", "x");
        expect(dav.requests.filter((line) => line.startsWith("MKCOL"))).toEqual(
          folders.slice(there).map((folder) => `MKCOL ${folder}`)
        );
      }
    }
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

  test("copy and move between two spellings of one path send nothing", async () => {
    const client = Object.assign(makeFakeClient(), {
      copyFile: () => Promise.reject(webdavError(403, "Forbidden")),
      moveFile: () => Promise.reject(webdavError(403, "Forbidden")),
    });

    const files = new Files({ adapter: webdav({ client }) });
    await files.upload("a/b.txt", "keep");
    await files.copy("a/b.txt", "a//b.txt");
    await files.move("a/b.txt", "a/./b.txt");

    const file = await files.download("a/b.txt");
    expect(await file.text()).toBe("keep");
    await expect(files.move("gone.txt", "/gone.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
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

  test("list with a prefix reads only the folders that can hold it", async () => {
    store.set("/docs/2024/a.txt", { bytes: new TextEncoder().encode("x") });
    store.set("/docs/2025/b.txt", { bytes: new TextEncoder().encode("x") });
    store.set("/other/c.txt", { bytes: new TextEncoder().encode("x") });
    const client = makeFakeClient();
    const realList = client.getDirectoryContents.bind(client);
    const read: string[] = [];
    client.getDirectoryContents = ((dir: string) => {
      read.push(dir);

      return dir === "/other"
        ? Promise.reject(webdavError(403, "Forbidden"))
        : realList(dir);
    }) as WebDAVClient["getDirectoryContents"];

    const files = new Files({ adapter: webdav({ client }) });

    const listed = async (prefix: string) => {
      read.length = 0;
      const { items } = await files.list({ prefix });

      return { keys: items.map(({ key }) => key), read: read.toSorted() };
    };

    expect(await listed("docs/2024/")).toEqual({
      keys: ["docs/2024/a.txt"],
      read: ["/", "/docs", "/docs/2024"],
    });
    expect(await listed("docs/2")).toEqual({
      keys: ["docs/2024/a.txt", "docs/2025/b.txt"],
      read: ["/", "/docs", "/docs/2024", "/docs/2025"],
    });
    expect(await listed("docs/missing/")).toEqual({
      keys: [],
      read: ["/", "/docs"],
    });
    // The folder that this account may not read.
    await expect(files.list({ prefix: "other/" })).rejects.toMatchObject({
      code: "Unauthorized",
    });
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
