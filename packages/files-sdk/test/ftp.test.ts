import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
import { once } from "node:events";
import { Readable } from "node:stream";
import type { Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { setTimeout as sleep } from "node:timers/promises";

import type { Client } from "basic-ftp";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type {
  OffsetResumableDriver,
  ResumableUploadSession,
} from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import {
  ftpError,
  makeFakeFtpServer,
  STABLE_MTIME,
} from "./fake-ftp-server.js";
import type { FakeFtpServer } from "./fake-ftp-server.js";
import { expectSourceReleased, refuseUpload } from "./refused-upload.js";

let server: FakeFtpServer;
let store: FakeFtpServer["store"];
let symlinks: FakeFtpServer["symlinks"];
let dirs: FakeFtpServer["dirs"];

const makeFakeClient = (): Client => server.connect();

// Connect-per-op path: mock basic-ftp's Client so a non-injected adapter can
// "connect" without a socket. Each instance is a fresh fake (sharing the
// module-level store) plus access()/close() to model the connection lifecycle.
let ftpAccessConfigs: unknown[] = [];
let ftpCloseCount = 0;

// When set, access() (connect + login) rejects with this error.
let ftpAccessError: Error | undefined;

// When set, close() throws this error.
let ftpCloseError: Error | undefined;

// oxlint-disable-next-line typescript/no-extraneous-class -- the adapter does `new Client()`, so the stub must be constructable.
class MockBasicFtpClient {
  constructor(_timeout?: number) {
    Object.assign(this, makeFakeClient(), {
      access: (config: unknown) => {
        ftpAccessConfigs.push(config);

        return ftpAccessError
          ? Promise.reject(ftpAccessError)
          : Promise.resolve({ code: 220 });
      },
      close: () => {
        ftpCloseCount += 1;

        if (ftpCloseError) {
          throw ftpCloseError;
        }
      },
    });
  }
}

mock.module("basic-ftp", () => ({ Client: MockBasicFtpClient }));

const { ftp, mapFtpError } = await import("../src/ftp/index.js");

const newFiles = (opts?: { publicBaseUrl?: string }) =>
  new Files({ adapter: ftp({ client: makeFakeClient(), ...opts }) });

beforeEach(() => {
  server = makeFakeFtpServer();
  ({ dirs, store, symlinks } = server);
});

describe("ftp adapter", () => {
  test("upload then download round-trips text", async () => {
    const files = newFiles();
    const result = await files.upload("docs/a.txt", "hello");
    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    const got = await files.download("docs/a.txt");
    expect(await got.text()).toBe("hello");
  });

  test("upload reports progress via trackProgress", async () => {
    const files = newFiles();
    const events: { loaded: number; total?: number }[] = [];
    await files.upload("docs/a.txt", "hello", {
      onProgress: (p) => events.push(p),
    });
    // The buffer is sent as one chunk, so one cumulative report with total.
    expect(events).toEqual([{ loaded: 5, total: 5 }]);
  });

  test("upload to root and a nested path coexist (cwd is restored)", async () => {
    // Regression: a nested upload changes cwd via ensureDir; a following
    // root-level op on the same (reused) connection must still resolve
    // against the login dir.
    const reused = new Files({ adapter: ftp({ client: makeFakeClient() }) });
    await reused.upload("nested/deep/a.txt", "deep");
    await reused.upload("root.txt", "root");
    const rootFile = await reused.download("root.txt");
    expect(await rootFile.text()).toBe("root");
    const nestedFile = await reused.download("nested/deep/a.txt");
    expect(await nestedFile.text()).toBe("deep");
  });

  test("a failed ensureDir mid-tree still restores the cwd (upload)", async () => {
    // basic-ftp's ensureDir cd's segment by segment, so a refused mkdir
    // leaves the connection parked inside the tree. The restore must run
    // from a finally or every later relative path on a reused connection
    // resolves against the wrong directory.
    const client = makeFakeClient();
    const files = new Files({ adapter: ftp({ client }) });
    await expect(
      files.upload("ok/denied/deep/a.txt", "x")
    ).rejects.toBeInstanceOf(FilesError);
    expect(await client.pwd()).toBe("");
    await files.upload("root.txt", "root");
    expect(store.has("root.txt")).toBe(true);
  });

  test("a failed ensureDir mid-tree still restores the cwd (move)", async () => {
    const client = makeFakeClient();
    const files = new Files({ adapter: ftp({ client }) });
    await files.upload("src.txt", "s");
    await expect(
      files.move("src.txt", "ok/denied/dst.txt")
    ).rejects.toBeInstanceOf(FilesError);
    expect(await client.pwd()).toBe("");
    expect(store.has("src.txt")).toBe(true);
  });

  test("download infers content type from the key extension", async () => {
    const files = newFiles();
    await files.upload("page.html", "<html></html>");
    const got = await files.download("page.html");
    expect(got.type).toBe("text/html; charset=utf-8");
  });

  test("head returns plain metadata with no body", async () => {
    const files = newFiles();
    await files.upload("a.bin", new Uint8Array([1, 2, 3, 4]));
    const meta = await files.head("a.bin");
    expect(meta).toEqual({
      contentType: "application/octet-stream",
      key: "a.bin",
      lastModified: STABLE_MTIME.getTime(),
      size: 4,
    });
  });

  test("download streams when as=stream", async () => {
    const files = newFiles();
    await files.upload("s.txt", "streamed");
    const got = await files.download("s.txt", { as: "stream" });
    expect(await got.text()).toBe("streamed");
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

  test("delete of a key in a missing directory is a no-op", async () => {
    const files = newFiles();
    await files.delete("no/such/dir/a.txt");
  });

  test("delete of a key that names a directory is a no-op", async () => {
    const files = newFiles();
    await files.upload("dir/a.txt", "x");
    await files.delete("dir");
    expect(await files.exists("dir/a.txt")).toBe(true);
  });

  test("delete surfaces a 550 refusal for a file that is still there", async () => {
    // 550 also means "permission denied": only a file that is really gone
    // makes the delete a no-op.
    const files = newFiles();
    store.set("locked.txt", Buffer.from("x"));
    await expect(files.delete("locked.txt")).rejects.toMatchObject({
      code: "Unauthorized",
      message: expect.stringContaining("550 Permission denied"),
    });
    expect(store.has("locked.txt")).toBe(true);
  });

  test("delete surfaces non-550 replies instead of reporting success", async () => {
    const files = newFiles();
    store.set("busy.txt", Buffer.from("x"));
    await expect(files.delete("busy.txt")).rejects.toMatchObject({
      code: "Provider",
    });
    expect(store.has("busy.txt")).toBe(true);
  });

  test("delete rethrows when the post-550 listing itself fails", async () => {
    const client = {
      close() {
        // no-op
      },
      list() {
        return Promise.reject(ftpError(421, "421 Service not available"));
      },
      remove() {
        return Promise.reject(ftpError(550, "550 not found"));
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("download of a missing key throws NotFound", async () => {
    const files = newFiles();
    await expect(files.download("nope.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("copy duplicates an object", async () => {
    const files = newFiles();
    await files.upload("src.txt", "payload");
    await files.copy("src.txt", "dst/copy.txt");
    const copied = await files.download("dst/copy.txt");
    expect(await copied.text()).toBe("payload");
    expect(await files.exists("src.txt")).toBe(true);
  });

  test("move renames natively into a new folder, no body round-trip", async () => {
    const files = newFiles();
    await files.upload("src.txt", "payload");
    await files.move("src.txt", "moved/dest.txt");
    expect(await files.exists("src.txt")).toBe(false);
    const moved = await files.download("moved/dest.txt");
    expect(await moved.text()).toBe("payload");
  });

  test("move of a missing source throws NotFound", async () => {
    const files = newFiles();
    await expect(files.move("nope.txt", "dst.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("move of a directory is NotFound, never a rename of its whole tree", async () => {
    // RNFR/RNTO renames a directory with everything under it; a directory is
    // not an object (head/exists report it missing), so neither is its move.
    const client = makeFakeClient();
    const renames: string[][] = [];
    client.rename = (from: string, to: string) => {
      renames.push([from, to]);

      return Promise.resolve({ code: 250, message: "" });
    };

    const files = new Files({ adapter: ftp({ client }) });
    await files.upload("dir/a.txt", "A");
    await expect(files.move("dir", "other")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(renames).toEqual([]);
    expect(store.get("dir/a.txt")?.toString()).toBe("A");
  });

  test("move of a missing source doesn't create the destination folder", async () => {
    const files = newFiles();
    await expect(
      files.move("nope.txt", "new-folder/dst.txt")
    ).rejects.toMatchObject({ code: "NotFound" });
    expect(dirs.has("new-folder")).toBe(false);
  });

  test("move still renames a file the server lists but refuses to SIZE", async () => {
    const client = makeFakeClient();
    client.size = () =>
      Promise.reject(ftpError(502, "502 SIZE not implemented"));
    const files = new Files({ adapter: ftp({ client }) });
    store.set("src.txt", Buffer.from("payload"));
    await files.move("src.txt", "dst.txt");
    expect(store.has("src.txt")).toBe(false);
    expect(store.get("dst.txt")?.toString()).toBe("payload");
  });

  test("move surfaces a transport failure while checking the source", async () => {
    const client = makeFakeClient();
    client.size = () =>
      Promise.reject(
        Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
      );
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    store.set("src.txt", Buffer.from("payload"));
    await expect(files.move("src.txt", "dst.txt")).rejects.toMatchObject({
      code: "Provider",
    });
    expect(store.has("src.txt")).toBe(true);
  });

  test("move overwrites an existing destination on a server that refuses RNTO over it", async () => {
    // IIS-style servers answer RNTO onto an existing file with a 550, which
    // a plain rename surfaced as a bogus NotFound.
    server.renameRefusesExisting = true;
    const files = newFiles();
    await files.upload("a.txt", "A");
    await files.upload("b.txt", "B");
    await files.move("a.txt", "b.txt");
    expect(store.has("a.txt")).toBe(false);
    expect(store.get("b.txt")?.toString()).toBe("A");
  });

  test("move never deletes the source through another spelling of it", async () => {
    // On a case-insensitive server `d/As.txt` and `d/as.txt` are one file, and
    // on some so are `d/a\u017F.txt` and `d./As.txt`: the delete-then-rename
    // fallback would delete the source itself.
    const client = makeFakeClient();
    client.rename = () => Promise.reject(ftpError(550, "550 Refused"));
    let deletes = 0;
    client.remove = () => {
      deletes += 1;

      return Promise.resolve({ code: 250, message: "", rawMessage: "" });
    };

    store.set("d/As.txt", Buffer.from("A"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });

    for (const to of ["d/as.txt", "d/a\u017F.txt", "d./As.txt", "D /As.txt"]) {
      // oxlint-disable-next-line no-await-in-loop -- one spelling per case
      await expect(files.move("d/As.txt", to)).rejects.toBeInstanceOf(
        FilesError
      );
    }

    expect(deletes).toBe(0);
  });

  test("move between two spellings of one path is a no-op", async () => {
    server.renameRefusesExisting = true;
    const files = newFiles();
    await files.upload("dir/a.txt", "A");
    await files.move("dir//a.txt", "dir/a.txt");
    expect(store.get("dir/a.txt")?.toString()).toBe("A");
  });

  test("download honors an open-ended byte range via REST offset", async () => {
    const files = newFiles();
    await files.upload("r.txt", "0123456789");
    const part = await files.download("r.txt", { range: { start: 4 } });
    expect(await part.text()).toBe("456789");
    expect(part.size).toBe(6);
  });

  test("download honors a bounded byte range (offset + client slice)", async () => {
    const files = newFiles();
    await files.upload("r.txt", "0123456789");
    const part = await files.download("r.txt", { range: { end: 5, start: 2 } });
    expect(await part.text()).toBe("2345");
    expect(part.size).toBe(4);
  });

  test("deleteMany removes keys idempotently", async () => {
    const files = newFiles();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    const result = await files.delete(["a.txt", "b.txt", "missing.txt"]);
    expect(result.results).toEqual(["a.txt", "b.txt", "missing.txt"]);
    expect(result.errors).toBeUndefined();
  });

  test("list walks recursively, paginates, and skips symlinks", async () => {
    const files = newFiles();
    await files.upload("a.txt", "1");
    await files.upload("nested/b.txt", "2");
    await files.upload("nested/c.txt", "3");
    symlinks.add("link.txt");

    const first = await files.list({ limit: 2 });
    expect(first.items.map((i) => i.key)).toEqual(["a.txt", "nested/b.txt"]);
    expect(first.cursor).toBe("nested/b.txt");
    const second = await files.list({ cursor: first.cursor, limit: 2 });
    expect(second.items.map((i) => i.key)).toEqual(["nested/c.txt"]);
    expect(second.cursor).toBeUndefined();

    const all = await files.list();
    expect(all.items.map((i) => i.key)).not.toContain("link.txt");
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
  });

  // FTP is a line protocol, so a CR or LF in a path would end the command.
  // basic-ftp refuses to send one, but before 6.2.3 that refusal could throw
  // from inside a socket handler; the adapter refuses the key itself so every
  // supported version fails the same deterministic way.
  test.each([
    ["a CRLF and a second command", "a.txt\r\nDELE a.txt"],
    ["an LF", "dir/b\n.txt"],
    ["a CR", "c\r.txt"],
  ])(
    "a key with %s is rejected before any command is sent",
    async (_label, key) => {
      const files = newFiles();
      await files.upload("a.txt", "x");

      const refused = {
        code: "Invalid",
        message: expect.stringMatching(/line breaks/u),
      };

      await expect(files.upload(key, "x")).rejects.toMatchObject(refused);
      await expect(files.download(key)).rejects.toMatchObject(refused);
      await expect(
        files.download(key, { range: { start: 1 } })
      ).rejects.toMatchObject(refused);
      await expect(files.head(key)).rejects.toMatchObject(refused);
      await expect(files.delete(key)).rejects.toMatchObject(refused);
      await expect(files.copy("a.txt", key)).rejects.toMatchObject(refused);
      expect([...store.keys()]).toEqual(["a.txt"]);
    }
  );

  test("metadata and cacheControl on upload throw", async () => {
    const files = newFiles();
    await expect(
      files.upload("a.txt", "x", { metadata: { k: "v" } })
    ).rejects.toThrow(/metadata/iu);
    await expect(
      files.upload("a.txt", "x", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl/iu);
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
      expect(caps.resumable).toBe(true);
      // copy() round-trips the bytes through the client.
      expect(caps.serverSideCopy).toBe(false);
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
      // upload() reports byte progress itself via trackProgress.
      expect(caps.uploadProgress).toBe(true);
    }
  });

  test("missing host throws at construction", () => {
    expect(() => ftp({})).toThrow(/missing connection/iu);
    expect(() => ftp({})).toThrow(expect.objectContaining({ code: "Invalid" }));
  });

  test("raw exposes the injected client", () => {
    const client = makeFakeClient();
    const adapter = ftp({ client });
    expect(adapter.raw).toBe(client);
    expect(adapter.name).toBe("ftp");
  });
});

describe("ftp connect-per-op (mocked basic-ftp)", () => {
  beforeEach(() => {
    ftpAccessConfigs = [];
    ftpCloseCount = 0;
    ftpAccessError = undefined;
    ftpCloseError = undefined;
  });

  test("a failed close does not mask the operation's result", async () => {
    ftpCloseError = new Error("socket already closed");
    const files = new Files({ adapter: ftp({ host: "h", user: "u" }) });
    await files.upload("a.txt", "hello");
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("hello");
    expect(ftpCloseCount).toBe(2);
  });

  test("a rejected login is Unauthorized and closes the socket", async () => {
    // Connect/login runs before the operation; its errors must go through the
    // mapper (530 → Unauthorized, not a retryable Provider) and the half-open
    // control connection must be closed.
    ftpAccessError = ftpError(530, "530 Login incorrect.");

    const files = new Files({
      adapter: ftp({ host: "h", password: "bad", user: "u" }),
    });

    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(ftpCloseCount).toBe(2);
  });

  test("an FTP_PORT that isn't a port is refused unless port is passed", () => {
    process.env.FTP_PORT = "21a";

    try {
      expect(() => ftp({ host: "h" })).toThrow("FTP_PORT");
      expect(() => ftp({ host: "h", port: 21 })).not.toThrow();
    } finally {
      delete process.env.FTP_PORT;
    }
  });

  test("a refused connection is a retryable Provider error", async () => {
    ftpAccessError = Object.assign(new Error("connect ECONNREFUSED"), {
      code: "ECONNREFUSED",
    });
    const files = new Files({ adapter: ftp({ host: "h", user: "u" }) });
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "Provider",
    });
    expect(ftpCloseCount).toBe(1);
  });

  test("connects and closes the connection for each operation", async () => {
    const files = new Files({
      adapter: ftp({ host: "ftp.example.com", password: "p", user: "u" }),
    });

    await files.upload("a.txt", "hello");
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("hello");
    expect(ftpAccessConfigs).toHaveLength(2);
    expect(ftpAccessConfigs[0]).toMatchObject({
      host: "ftp.example.com",
      password: "p",
      port: 21,
      user: "u",
    });
    expect(ftpCloseCount).toBe(2);
  });

  test("FTP_SECURE=implicit reaches the access config", async () => {
    process.env.FTP_SECURE = "implicit";

    try {
      const files = new Files({ adapter: ftp({ host: "h", user: "u" }) });
      await files.exists("missing.txt");
      expect(ftpAccessConfigs[0]).toMatchObject({ secure: "implicit" });
    } finally {
      delete process.env.FTP_SECURE;
    }
  });

  test("defaults to TLS, requires explicit plaintext and refuses unknown modes", async () => {
    const previous = process.env.FTP_SECURE;

    try {
      delete process.env.FTP_SECURE;
      await new Files({ adapter: ftp({ host: "h" }) }).exists("a");
      process.env.FTP_SECURE = "false";
      await new Files({ adapter: ftp({ host: "h" }) }).exists("a");
      process.env.FTP_SECURE = "tru";
      expect(() => ftp({ host: "h" })).toThrow("FTP_SECURE");
      await new Files({ adapter: ftp({ host: "h", secure: true }) }).exists(
        "a"
      );
      await new Files({ adapter: ftp({ host: "h", secure: false }) }).exists(
        "a"
      );
      expect(ftpAccessConfigs).toMatchObject([
        { secure: true },
        { secure: false },
        { secure: true },
        { secure: false },
      ]);
      // @ts-expect-error — JSON options have no static type checking
      expect(() => ftp({ host: "h", secure: "off" })).toThrow("secure");
    } finally {
      if (previous === undefined) {
        delete process.env.FTP_SECURE;
      } else {
        process.env.FTP_SECURE = previous;
      }
    }
  });

  test("FTP_SECURE=true reaches the access config", async () => {
    process.env.FTP_SECURE = "true";

    try {
      const files = new Files({ adapter: ftp({ host: "h", user: "u" }) });
      await files.exists("missing.txt");
      expect(ftpAccessConfigs[0]).toMatchObject({ secure: true });
    } finally {
      delete process.env.FTP_SECURE;
    }
  });

  test("raw exposes a connect() factory when not injected", async () => {
    const adapter = ftp({ host: "h", user: "u" });
    const raw = adapter.raw as { connect: () => Promise<unknown> };
    expect(typeof raw.connect).toBe("function");
    expect(await raw.connect()).toBeDefined();
  });

  test("aborting an owned connection closes it once (idempotent release)", async () => {
    // An owned (non-injected) connection releases via close(). Aborting mid-op
    // fires the abort handler's release(); the operation then completes and the
    // finally block releases again — close() must still only run once.
    const files = new Files({ adapter: ftp({ host: "h", user: "u" }) });
    const controller = new AbortController();
    let enqueue!: (chunk: Uint8Array) => void;
    let close!: () => void;

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        enqueue = (chunk) => c.enqueue(chunk);
        close = () => c.close();
      },
    });

    const pending = files.upload("a.txt", stream, {
      signal: controller.signal,
    });

    // Push one chunk and let the upload park in `uploadFrom`'s `for await`,
    // having already registered its abort listener.
    enqueue(new TextEncoder().encode("partial"));
    await sleep(0);
    // Abort fires the handler's release() (close once); completing the stream
    // then drives the finally block's release() (a no-op via the guard).
    controller.abort();
    close();
    await expect(pending).rejects.toBeDefined();
    await sleep(0);
    expect(ftpCloseCount).toBe(1);
  });
});

// basic-ftp runs one task per control connection: starting a second while one
// is pending closes the connection for good ("User launched a task while
// another one is still running"). This wrapper enforces the same rule on the
// fake, yielding before each command so overlapping calls actually overlap.
const FTP_TASKS = new Set([
  "appendFrom",
  "cd",
  "downloadTo",
  "ensureDir",
  "lastMod",
  "list",
  "pwd",
  "remove",
  "rename",
  "size",
  "uploadFrom",
]);

const makeStrictClient = (base: Client = makeFakeClient()) => {
  const state = { closed: false, commands: [] as string[] };
  let busy = false;
  const target = base as unknown as Record<string, unknown>;

  const client = new Proxy(target, {
    get(obj, prop) {
      const value = obj[prop as string];

      if (!(typeof prop === "string" && FTP_TASKS.has(prop))) {
        return value;
      }

      const fn = value as (...args: unknown[]) => Promise<unknown>;

      return async (...args: unknown[]) => {
        if (busy) {
          state.closed = true;
        }

        if (state.closed) {
          throw new Error(
            "User launched a task while another one is still running"
          );
        }

        busy = true;
        state.commands.push(`${prop} ${String(args[0])}`);

        try {
          await sleep(1);

          return await fn.apply(obj, args);
        } finally {
          busy = false;
        }
      };
    },
  }) as unknown as Client;

  return { client, state };
};

// A fake whose RETR completes only once `finishTransfer()` is called — a
// stand-in for a consumer that hasn't drained the data socket yet.
const makeGatedDownloads = () => {
  const waiters: (() => void)[] = [];
  let finished = false;
  const base = makeFakeClient();
  base.downloadTo = async (dest: Writable, path: string) => {
    if (!finished) {
      // oxlint-disable-next-line promise/avoid-new -- test needs a transfer that settles on demand.
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }

    dest.end(store.get(path));
    await once(dest, "finish");

    return { code: 226, message: "", rawMessage: "" };
  };

  const finishTransfer = (): void => {
    finished = true;

    for (const wake of waiters.splice(0)) {
      wake();
    }
  };

  return { base, finishTransfer };
};

describe("ftp injected client: one command at a time", () => {
  test("concurrent calls on an injected client queue instead of colliding", async () => {
    const { client, state } = makeStrictClient();
    store.set("a.txt", Buffer.from("aaa"));
    store.set("b.txt", Buffer.from("bb"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });

    const [a, b, got, uploaded, there] = await Promise.all([
      files.head("a.txt"),
      files.head("b.txt"),
      files.download("a.txt"),
      files.upload("dir/c.txt", "c"),
      files.exists("b.txt"),
    ]);

    expect([a.size, b.size, await got.text(), uploaded.size, there]).toEqual([
      3,
      2,
      "aaa",
      1,
      true,
    ]);
    expect(state.closed).toBe(false);
    // The nested upload's cd/ensureDir ran without another call landing
    // inside its changed working directory.
    expect(store.get("dir/c.txt")?.toString()).toBe("c");
    expect(await client.pwd()).toBe("");
  });

  test("the core's bulk fan-out runs serially on an injected client", async () => {
    const { client, state } = makeStrictClient();
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const keys = Array.from({ length: 10 }, (_, i) => `k${i}.txt`);

    const uploaded = await files.upload(
      keys.map((key) => ({ body: key, key }))
    );

    expect(uploaded.errors).toBeUndefined();
    const heads = await files.head(keys);
    expect(heads.errors).toBeUndefined();
    expect(heads.results.map((info) => info.key)).toEqual(keys);
    expect(state.closed).toBe(false);
  });

  test("a failing call does not wedge the queue", async () => {
    const { client, state } = makeStrictClient();
    store.set("ok.txt", Buffer.from("ok"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });

    const [missing, found] = await Promise.allSettled([
      files.head("missing.txt"),
      files.head("ok.txt"),
    ]);

    expect(missing).toMatchObject({
      reason: { code: "NotFound" },
      status: "rejected",
    });
    expect(found).toMatchObject({ status: "fulfilled", value: { size: 2 } });
    const again = await files.head("ok.txt");
    expect(again.size).toBe(2);
    expect(state.closed).toBe(false);
  });

  test("a stream download holds the client until its transfer settles", async () => {
    // basic-ftp's RETR task only resolves once the consumer has drained the
    // data socket, so the next queued call must wait for it — not just for
    // download() to return the StoredFile.
    const { base, finishTransfer } = makeGatedDownloads();
    const { client, state } = makeStrictClient(base);
    store.set("s.txt", Buffer.from("streamed"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const got = await files.download("s.txt", { as: "stream" });
    const head = files.head("s.txt");
    await sleep(10);
    // head() is still queued behind the in-flight RETR: only download()'s own
    // SIZE has run.
    expect(state.commands.filter((c) => c === "size s.txt")).toHaveLength(1);
    finishTransfer();
    expect(await got.text()).toBe("streamed");
    const headed = await head;
    expect(headed.size).toBe(8);
    expect(state.closed).toBe(false);
  });

  test("a call aborted while queued never reaches the client", async () => {
    const { base, finishTransfer } = makeGatedDownloads();
    const { client, state } = makeStrictClient(base);
    store.set("s.txt", Buffer.from("x"));
    store.set("other.txt", Buffer.from("y"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const got = await files.download("s.txt", { as: "stream" });
    const controller = new AbortController();
    const queued = files.head("other.txt", { signal: controller.signal });
    controller.abort();
    await expect(queued).rejects.toMatchObject({ aborted: true });
    finishTransfer();
    expect(await got.text()).toBe("x");
    await sleep(5);
    expect(state.commands).not.toContain("size other.txt");
    // The abandoned turn was handed back: the queue keeps moving.
    const other = await files.head("other.txt");
    expect(other.size).toBe(1);
  });

  test("a stream download aborted before its transfer starts gives the client back", async () => {
    const sizeAsked = Promise.withResolvers<null>();
    const answerSize = Promise.withResolvers<null>();
    const fake = makeFakeClient();

    const client = {
      ...fake,
      async size(path: string) {
        sizeAsked.resolve(null);
        await answerSize.promise;

        return fake.size(path);
      },
    } as unknown as Client;

    // Larger than the stream's buffer, so the transfer only settles once read.
    store.set("s.txt", Buffer.alloc(1_000_000));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const controller = new AbortController();

    const abandoned = files.download("s.txt", {
      as: "stream",
      signal: controller.signal,
    });

    await sizeAsked.promise;
    controller.abort();
    await expect(abandoned).rejects.toMatchObject({ aborted: true });
    answerSize.resolve(null);
    // Nobody holds the abandoned stream, so a transfer into it would never
    // drain and this call would wait for its turn for good.
    const next = await files.head("s.txt", { timeout: 500 });
    expect(next.size).toBe(1_000_000);
  });

  test("an adapter-level call whose signal fired while queued rejects as aborted", async () => {
    const { base, finishTransfer } = makeGatedDownloads();
    store.set("s.txt", Buffer.from("x"));
    const adapter = ftp({ client: makeStrictClient(base).client });
    const got = await adapter.download("s.txt", { as: "stream" });
    const controller = new AbortController();

    const queued = adapter.download("s.txt", {
      as: "stream",
      signal: controller.signal,
    });

    controller.abort(new Error("stop"));
    finishTransfer();
    expect(await got.text()).toBe("x");
    await expect(queued).rejects.toMatchObject({
      aborted: true,
      message: expect.stringMatching(/stop/u),
    });
  });
});

describe("ftp edge cases (injected client)", () => {
  test("a write the server refuses for lack of permission is Unauthorized", async () => {
    const fake = makeFakeClient();

    const refuse = (message: string) => {
      const reject = () => Promise.reject(ftpError(550, message));
      const client = { ...fake, appendFrom: reject, uploadFrom: reject };

      return new Files({
        adapter: ftp({ client: client as unknown as Client }),
        retries: 0,
      });
    };

    const files = refuse("550 Permission denied.");

    for (const upload of [
      () => files.upload("a.txt", "x"),
      () => files.upload("dir/a.txt", "x"),
      () => files.upload("a.txt", "x", { control: new UploadControl() }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one FTP connection, asserted in turn
      await expect(upload()).rejects.toMatchObject({ code: "Unauthorized" });
    }

    // Any other 550 keeps its usual meaning.
    await expect(
      refuse("550 No such directory.").upload("a.txt", "x")
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  test("a key ending in a slash is refused, a list prefix ending in one is not", async () => {
    const files = newFiles();
    await files.upload("docs/a.txt", "a");
    await files.upload("notes", "keep");
    await expect(files.delete("notes/")).rejects.toMatchObject({
      code: "Invalid",
    });
    expect(await files.exists("notes")).toBe(true);
    const listed = await files.list({ prefix: "docs/" });
    expect(listed.items.map((item) => item.key)).toEqual(["docs/a.txt"]);
  });

  test("url rejects responseContentDisposition when publicBaseUrl is set", async () => {
    const files = newFiles({ publicBaseUrl: "https://cdn.example.com" });
    await expect(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/responseContentDisposition/iu),
    });
    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("url with responseContentDisposition but no publicBaseUrl throws", async () => {
    const files = newFiles();
    await expect(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/responseContentDisposition/iu),
    });
    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("deleteMany collects a transport error and continues", async () => {
    const files = newFiles();
    await files.upload("ok.txt", "1");
    await files.upload("after.txt", "2");
    const result = await files.delete(["ok.txt", "boom.txt", "after.txt"]);
    expect(result.results).toEqual(["ok.txt", "after.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["boom.txt"]);
  });

  test("deleteMany reports a refused delete instead of listing it as deleted", async () => {
    const files = newFiles();
    await files.upload("ok.txt", "1");
    store.set("locked.txt", Buffer.from("2"));
    const result = await files.delete(["ok.txt", "locked.txt"]);
    expect(result.results).toEqual(["ok.txt"]);
    expect(result.errors?.map((e) => [e.key, e.error.code])).toEqual([
      ["locked.txt", "Unauthorized"],
    ]);
  });

  test("a bulk delete with stopOnError runs per key and stops at the first error", async () => {
    const files = newFiles();
    await files.upload("ok.txt", "1");
    await files.upload("after.txt", "2");

    const result = await files.delete(["ok.txt", "boom.txt", "after.txt"], {
      stopOnError: true,
    });

    expect(result.results).toEqual(["ok.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["boom.txt"]);
    expect(store.has("after.txt")).toBe(true);
  });

  test("deleteMany stops at the first error when stopOnError is set", async () => {
    const adapter = ftp({ client: makeFakeClient() });
    const files = new Files({ adapter });
    await files.upload("ok.txt", "1");
    await files.upload("after.txt", "2");

    const result = await adapter.deleteMany?.(
      ["ok.txt", "boom.txt", "after.txt"],
      { stopOnError: true }
    );

    expect(result?.results).toEqual(["ok.txt"]);
    expect(result?.errors?.map((e) => e.key)).toEqual(["boom.txt"]);
    expect(store.has("after.txt")).toBe(true);
  });

  test("a bulk delete cut off by the timeout deletes no further key behind the result", async () => {
    const client = makeFakeClient();
    const remove = client.remove.bind(client);
    Object.assign(client, {
      async remove(path: string, ignoreErrorCodes?: boolean) {
        if (path.includes("slow")) {
          // Outlives the instance's timeout.
          await sleep(60);
        }

        return remove(path, ignoreErrorCodes);
      },
    });
    const files = new Files({ adapter: ftp({ client }), timeout: 20 });
    await files.upload("a.txt", "1");
    await files.upload("slow.txt", "2");
    await files.upload("c.txt", "3");
    const result = await files.delete(["a.txt", "slow.txt", "c.txt"]);
    // The timeout cut the only slice off, so every key is reported with it.
    expect(result.results).toEqual([]);
    expect(result.errors?.map((entry) => entry.key)).toEqual([
      "a.txt",
      "slow.txt",
      "c.txt",
    ]);

    for (const entry of result.errors ?? []) {
      expect(entry.error.timedOut).toBe(true);
    }

    // Once the in-flight delete settles, the adapter stops instead of moving
    // on to keys the caller was told weren't deleted.
    await sleep(100);
    expect(store.has("a.txt")).toBe(false);
    expect(store.has("c.txt")).toBe(true);
  });

  test("aborting a stalled stream upload frees an injected client", async () => {
    const files = newFiles();
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<unknown>();

    const body = new ReadableStream<Uint8Array>({
      // A source that fails to cancel must not surface as an unhandled rejection.
      cancel(reason) {
        cancelled.resolve(reason);
        throw new Error("cancel failed");
      },
      // Sends one chunk, then nothing more until the abort.
      start(stream) {
        stream.enqueue(new TextEncoder().encode("partial"));
      },
    });

    const upload = files.upload("a.txt", body, { signal: controller.signal });
    setTimeout(() => controller.abort("stop"), 5);
    await expect(upload).rejects.toMatchObject({ aborted: true });
    expect(await cancelled.promise).toBe("stop");

    await files.upload("b.txt", "after");
    expect(await files.exists("b.txt")).toBe(true);
  });

  test("a refused upload lets go of its source, with a signal or without", async () => {
    const client = Object.assign(makeFakeClient(), {
      uploadFrom: refuseUpload,
    });

    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    await expectSourceReleased((source) => files.upload("s.bin", source));

    const { signal } = new AbortController();
    await expectSourceReleased((source) =>
      files.upload("s.bin", source, { signal })
    );
  });

  test("uploading a ReadableStream looks up the size after transfer", async () => {
    const files = newFiles();

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("streamy"));
        c.close();
      },
    });

    const events: { loaded: number; total?: number }[] = [];

    const result = await files.upload("s.bin", stream, {
      onProgress: (p) => events.push(p),
    });

    expect(result.size).toBe(7);
    // An unknown-length stream reports bytes sent with no total.
    expect(events).toEqual([{ loaded: 7 }]);
  });

  test("a relative root scopes keys and the list start dir", async () => {
    const files = new Files({
      adapter: ftp({ client: makeFakeClient(), root: "base" }),
    });

    await files.upload("a.txt", "hi");
    expect(store.has("base/a.txt")).toBe(true);
    const listed = await files.list();
    expect(listed.items.map((i) => i.key)).toEqual(["a.txt"]);
  });

  test("deleteMany with no keys returns early", async () => {
    const files = newFiles();
    const result = await files.delete([]);
    expect(result.results).toEqual([]);
    expect(result.errors).toBeUndefined();
  });

  test("an absolute root is exposed and resolves the list start dir", () => {
    const adapter = ftp({ client: makeFakeClient(), root: "/" });
    expect(adapter.root).toBe("/");
  });

  test("stream download of a missing key releases and throws NotFound", async () => {
    const files = newFiles();
    await expect(
      files.download("nope.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "NotFound" });
  });

  test("stream download wires an abort signal", async () => {
    const files = newFiles();
    await files.upload("s.txt", "streamed");
    const controller = new AbortController();

    const got = await files.download("s.txt", {
      as: "stream",
      signal: controller.signal,
    });

    expect(got.size).toBe(8);
    // Aborting runs the registered handler (destroy + release).
    controller.abort();
  });

  test("a consumed stream download detaches from a long-lived signal", async () => {
    // A constructor-level signal outlives every call; a listener left on it
    // would pin each download's connection and stream for its lifetime.
    const controller = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const { signal } = controller;
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, fn: unknown, opts?: unknown) => {
      added.push(fn);
      add(type, fn as EventListener, opts as AddEventListenerOptions);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, fn: unknown) => {
      removed.push(fn);
      remove(type, fn as EventListener);
    }) as typeof signal.removeEventListener;

    const files = new Files({
      adapter: ftp({ client: makeFakeClient() }),
      signal,
    });

    await files.upload("s.txt", "streamed");
    const got = await files.download("s.txt", { as: "stream" });
    expect(await got.text()).toBe("streamed");
    await sleep(0);
    expect(added.length).toBeGreaterThan(0);

    for (const fn of added) {
      expect(removed).toContain(fn);
    }
  });

  test("an absolute root resolves root-level keys and walks the tree", async () => {
    // root "/" exercises splitRemote's idx===0 branch (dir "/"), childListPath's
    // "/" branch during the recursive walk, and remoteRoot's absolute branch.
    const files = new Files({
      adapter: ftp({ client: makeFakeClient(), root: "/" }),
    });

    const result = await files.upload("file.txt", "hi");
    expect(result.size).toBe(2);
    // Pre-seed a nested tree (stored at the resolved relative paths the walk
    // lists) so the recursion descends through a "/"-rooted directory.
    store.set("a.txt", Buffer.from("1"));
    store.set("nested/b.txt", Buffer.from("2"));
    const listed = await files.list();
    expect(listed.items.map((i) => i.key)).toEqual([
      "a.txt",
      "file.txt",
      "nested/b.txt",
    ]);
  });

  test("head omits lastModified when the MDTM probe yields no date", async () => {
    // lastMod resolving to undefined exercises lastModMs's early return, so the
    // StoredFile carries size but no lastModified.
    const client = {
      close() {
        // no-op
      },
      lastMod() {
        return Promise.resolve();
      },
      size() {
        return Promise.resolve(3);
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    const meta = await files.head("a.txt");
    expect(meta.size).toBe(3);
    expect(meta.lastModified).toBeUndefined();
  });

  test("head omits lastModified when the server rejects MDTM", async () => {
    const client = {
      close() {
        // no-op
      },
      lastMod() {
        return Promise.reject(ftpError(502, "502 Command not implemented"));
      },
      size() {
        return Promise.resolve(3);
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    const meta = await files.head("a.txt");
    expect(meta.size).toBe(3);
    expect(meta.lastModified).toBeUndefined();
  });

  test("stream download surfaces a transfer error on the returned stream", async () => {
    // size() succeeds (so the StoredFile is built) but the background transfer
    // rejects — the fire-and-forget .catch destroys the stream with that error.
    const client = {
      close() {
        // no-op
      },
      downloadTo() {
        // Reject after a tick so the consumer is reading when the transfer
        // fails — the .catch then destroys the live stream with the error.
        // oxlint-disable-next-line promise/avoid-new -- test needs a deferred rejection.
        return new Promise((_resolve, reject) => {
          setImmediate(() => reject(ftpError(550, "550 transfer aborted")));
        });
      },
      lastMod() {
        return Promise.resolve(STABLE_MTIME);
      },
      size() {
        return Promise.resolve(10);
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    const got = await files.download("a.txt", { as: "stream" });
    expect(got.size).toBe(10);
    const reader = (got.stream() as ReadableStream<Uint8Array>).getReader();
    await expect(reader.read()).rejects.toThrow(/transfer aborted/u);
  });

  test("a streamed download cut short by the server fails instead of ending", async () => {
    // Like basic-ftp, the data connection closes and ends the destination
    // before the reply that says the file is incomplete.
    const client = {
      ...makeFakeClient(),
      async downloadTo(dest: Writable) {
        await pipeline(Readable.from([Buffer.from("part")]), dest);
        await sleep(5);
        throw ftpError(426, "426 Connection closed; transfer aborted.");
      },
    } as unknown as Client;

    store.set("a.txt", Buffer.from("part of the file"));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const got = await files.download("a.txt", { as: "stream" });
    await expect(got.text()).rejects.toThrow(/426/u);

    // Nobody has to read the stream for the failure to be handled, and a late
    // reader still gets it.
    const unread = await files.download("a.txt", { as: "stream" });
    await sleep(20);
    await expect(unread.text()).rejects.toThrow(/426/u);
  });

  test("cancelling a streamed download part way gives the client back", async () => {
    let failure: unknown;

    const client = {
      ...makeFakeClient(),
      async downloadTo(dest: Writable) {
        try {
          await pipeline(
            Readable.from(Array.from({ length: 64 }, () => Buffer.alloc(9000))),
            dest
          );
        } catch (error) {
          failure = error;
          throw error;
        }
      },
    } as unknown as Client;

    store.set("a.txt", Buffer.alloc(64 * 9000));
    const files = new Files({ adapter: ftp({ client }), retries: 0 });
    const got = await files.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    await reader.read();
    await reader.cancel();
    const head = await files.head("a.txt", { timeout: 500 });
    expect(head.size).toBe(64 * 9000);
    expect(failure).toBeInstanceOf(Error);
  });

  test("list of a missing root returns an empty page", async () => {
    // A NotFound while walking the root is swallowed: the listing is empty.
    const client = {
      close() {
        // no-op
      },
      list() {
        return Promise.reject(ftpError(550, "550 not found"));
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    const result = await files.list();
    expect(result.items).toEqual([]);
    expect(result.cursor).toBeUndefined();
  });

  test("list skips a subdirectory that vanished mid-walk", async () => {
    // A NotFound on a nested directory must not wipe out the whole listing —
    // only a missing root lists as empty.
    const client = makeFakeClient();
    const realList = client.list.bind(client);
    client.list = (dir?: string) =>
      dir === "gone"
        ? Promise.reject(ftpError(550, "550 No such directory"))
        : realList(dir);
    store.set("a.txt", Buffer.from("1"));
    store.set("gone/b.txt", Buffer.from("2"));
    store.set("kept/c.txt", Buffer.from("3"));
    const files = new Files({ adapter: ftp({ client }) });
    const result = await files.list();
    expect(result.items.map((i) => i.key)).toEqual(["a.txt", "kept/c.txt"]);
  });

  test("list with a prefix reads only the folders that can hold it", async () => {
    store.set("docs/2024/a.txt", Buffer.from("x"));
    store.set("docs/2025/b.txt", Buffer.from("x"));
    store.set("other/c.txt", Buffer.from("x"));
    const client = makeFakeClient();
    const realList = client.list.bind(client);
    const read: string[] = [];
    client.list = (dir = "") => {
      read.push(dir);

      return dir === "other"
        ? Promise.reject(ftpError(530, "530 not logged in"))
        : realList(dir);
    };

    const files = new Files({ adapter: ftp({ client }) });

    const listed = async (prefix: string) => {
      read.length = 0;
      const { items } = await files.list({ prefix });

      return { keys: items.map(({ key }) => key), read: read.toSorted() };
    };

    expect(await listed("docs/2024/")).toEqual({
      keys: ["docs/2024/a.txt"],
      read: [".", "docs", "docs/2024"],
    });
    expect(await listed("docs/2")).toEqual({
      keys: ["docs/2024/a.txt", "docs/2025/b.txt"],
      read: [".", "docs", "docs/2024", "docs/2025"],
    });
    expect(await listed("docs/missing/")).toEqual({
      keys: [],
      read: [".", "docs"],
    });
    // The folder that this account may not read.
    await expect(files.list({ prefix: "other/" })).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("list rethrows a nested non-NotFound error", async () => {
    const client = makeFakeClient();
    const realList = client.list.bind(client);
    client.list = (dir?: string) =>
      dir === "nested"
        ? Promise.reject(ftpError(530, "530 not logged in"))
        : realList(dir);
    store.set("nested/b.txt", Buffer.from("2"));
    const files = new Files({ adapter: ftp({ client }) });
    await expect(files.list()).rejects.toMatchObject({ code: "Unauthorized" });
  });

  test("a transient 450 on the root is an error, not an empty listing", async () => {
    const client = {
      close() {
        // no-op
      },
      list() {
        return Promise.reject(ftpError(450, "450 Directory busy"));
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    await expect(files.list()).rejects.toMatchObject({ code: "Provider" });
  });

  test("list rethrows a non-NotFound walk error", async () => {
    const client = {
      close() {
        // no-op
      },
      list() {
        return Promise.reject(ftpError(530, "530 not logged in"));
      },
    } as unknown as Client;

    const files = new Files({ adapter: ftp({ client }) });
    await expect(files.list()).rejects.toMatchObject({ code: "Unauthorized" });
  });
});

describe("mapFtpError", () => {
  test("classifies FTP reply codes", () => {
    expect(mapFtpError(ftpError(550, "not found")).code).toBe("NotFound");
    expect(mapFtpError(ftpError(530, "not logged in")).code).toBe(
      "Unauthorized"
    );
    expect(mapFtpError(ftpError(552, "quota exceeded")).code).toBe("Conflict");
    expect(mapFtpError(ftpError(421, "service unavailable")).code).toBe(
      "Provider"
    );
    // 450 "file unavailable (busy)" is transient → retryable, not NotFound.
    expect(mapFtpError(ftpError(450, "file busy")).code).toBe("Provider");
    // Socket errors arrive with a string code → Provider (retryable).
    expect(mapFtpError({ code: "ECONNREFUSED" }).code).toBe("Provider");
  });

  test("passes through an existing FilesError unchanged", () => {
    const err = new FilesError("Unauthorized", "x");
    expect(mapFtpError(err)).toBe(err);
  });
});

const driverFor = (client: Client, key: string): OffsetResumableDriver => {
  const adapter = ftp({ client });

  if (!adapter.resumableUpload) {
    throw new Error("ftp adapter lost resumableUpload");
  }

  return adapter.resumableUpload(key, {}) as OffsetResumableDriver;
};

describe("ftp resumable uploads", () => {
  test("fresh upload appends chunks and completes", async () => {
    const files = newFiles();
    const control = new UploadControl();

    const result = await files.upload("big.bin", "abcdefghijkl", {
      control,
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(control.status).toBe("completed");
    const got = await files.download("big.bin");
    expect(await got.text()).toBe("abcdefghijkl");
    expect(control.session?.provider).toBe("ftp");
  });

  test("fresh upload into a missing nested directory creates the parent first", async () => {
    // APPE 550s when the destination directory doesn't exist. begin() has to
    // create it (restoring the cwd) the same way plain upload() and move() do.
    const client = makeFakeClient();
    const files = new Files({ adapter: ftp({ client }) });

    const result = await files.upload("videos/clips/clip.bin", "abcdefghijkl", {
      control: new UploadControl(),
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(dirs.has("videos/clips")).toBe(true);
    expect(await client.pwd()).toBe("");
    const got = await files.download("videos/clips/clip.bin");
    expect(await got.text()).toBe("abcdefghijkl");
  });

  test("resumes from the remote size in a new connection", async () => {
    const writer = newFiles();
    const control = new UploadControl();
    let paused = false;

    const pending = writer
      .upload("r.bin", "abcdefghijkl", {
        control,
        multipart: { concurrency: 1, partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 4 && !paused) {
            paused = true;
            control.pause();
          }
        },
      })
      .catch(() => {
        // Abandoned — resumed below against the same remote store.
      });

    await sleep(0);
    await sleep(0);
    const token = structuredClone(control.toJSON()) as ResumableUploadSession;
    expect(token.provider).toBe("ftp");

    const resumer = newFiles();

    const result = await resumer.upload("r.bin", "abcdefghijkl", {
      control: UploadControl.from(token),
      multipart: { concurrency: 1, partSize: 4 },
    });

    expect(result.size).toBe(12);
    const got = await resumer.download("r.bin");
    expect(await got.text()).toBe("abcdefghijkl");
    void pending;
  });

  test("abort removes the partial", async () => {
    const files = newFiles();
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("a.bin", "abcdefghijkl", {
      control,
      multipart: { concurrency: 1, partSize: 4 },
      onProgress: ({ loaded }) => {
        if (loaded === 4 && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(await files.exists("a.bin")).toBe(false);
  });

  test("a retried chunk whose append landed is not appended twice", async () => {
    // The server persists the append but the success reply is lost: the
    // orchestrator retries the chunk. APPE writes at EOF, so a blind retry
    // would duplicate the chunk's bytes mid-file — uploadAt must notice the
    // remote size already advanced and skip the write.
    const client = makeFakeClient();
    const realAppend = client.appendFrom.bind(client);
    let failNext = true;
    client.appendFrom = async (source: Readable, path: string) => {
      const result = await realAppend(source, path);

      if (failNext && path.includes("lost.bin")) {
        failNext = false;
        throw ftpError(421, "421 reply lost");
      }

      return result;
    };

    const files = new Files({ adapter: ftp({ client }) });

    const result = await files.upload("lost.bin", "abcdefghijkl", {
      control: new UploadControl(),
      multipart: { concurrency: 1, partSize: 4 },
      retries: 2,
    });

    expect(result.size).toBe(12);
    const got = await files.download("lost.bin");
    expect(await got.text()).toBe("abcdefghijkl");
  });

  test("a partial removed during the upload fails it and keeps the old object", async () => {
    const files = new Files({
      adapter: ftp({ client: makeFakeClient() }),
      retries: 0,
    });

    await files.upload("p.bin", "old");

    await expect(
      files.upload("p.bin", "abcdefghijkl", {
        control: new UploadControl(),
        multipart: { partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 8) {
            store.delete("p.bin.fls-part");
          }
        },
      })
    ).rejects.toThrow("made no progress");
    expect(store.get("p.bin")?.toString()).toBe("old");
  });

  test("a chunk isn't appended when the server can't say how far the upload got", async () => {
    const client = makeFakeClient();
    store.set("t.bin.fls-part", Buffer.from("abcd"));
    client.size = () => Promise.reject(ftpError(450, "450 busy"));

    await expect(
      driverFor(client, "t.bin").uploadAt({
        data: new Uint8Array([1]),
        isLast: true,
        offset: 4,
        total: 5,
      })
    ).rejects.toMatchObject({ code: "Provider" });
    expect(store.get("t.bin.fls-part")?.toString()).toBe("abcd");
  });

  test("a paused upload stages its partial and leaves the existing object intact", async () => {
    const files = newFiles();
    await files.upload("r.bin", "old");
    const control = new UploadControl();

    const { promise: reachedPause, resolve: onPause } =
      Promise.withResolvers<undefined>();

    const pending = files
      .upload("r.bin", "abcdefghijkl", {
        control,
        multipart: { concurrency: 1, partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 4 && control.status !== "paused") {
            control.pause();
            onPause();
          }
        },
      })
      .catch(() => {
        // Abandoned — resumed below.
      });

    await reachedPause;
    // The key still serves the old bytes; the partial sits beside it and
    // never shows up in list().
    expect(store.get("r.bin")?.toString()).toBe("old");
    expect(store.get("r.bin.fls-part")?.toString()).toBe("abcd");
    const listed = await files.list();
    expect(listed.items.map((i) => i.key)).toEqual(["r.bin"]);

    const token = structuredClone(control.toJSON()) as ResumableUploadSession;

    const result = await newFiles().upload("r.bin", "abcdefghijkl", {
      control: UploadControl.from(token),
      multipart: { concurrency: 1, partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(store.get("r.bin")?.toString()).toBe("abcdefghijkl");
    expect(store.has("r.bin.fls-part")).toBe(false);
    void pending;
  });

  test("abort discards the partial but keeps an existing object", async () => {
    const files = newFiles();
    await files.upload("a.bin", "old");
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("a.bin", "abcdefghijkl", {
      control,
      multipart: { concurrency: 1, partSize: 4 },
      onProgress: ({ loaded }) => {
        if (loaded === 4 && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(store.get("a.bin")?.toString()).toBe("old");
    expect(store.has("a.bin.fls-part")).toBe(false);
  });

  test("complete replaces the target on a server that refuses RNTO over a file", async () => {
    server.renameRefusesExisting = true;
    const files = newFiles();
    await files.upload("w.bin", "old");

    const result = await files.upload("w.bin", "abcdefghijkl", {
      control: new UploadControl(),
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(store.get("w.bin")?.toString()).toBe("abcdefghijkl");
    expect(store.has("w.bin.fls-part")).toBe(false);
  });

  test("probe starts from zero when no partial is staged", async () => {
    await expect(driverFor(makeFakeClient(), "t.bin").probe()).resolves.toEqual(
      { nextOffset: 0 }
    );
  });

  test("complete leaves the target alone when the rename fails transiently", async () => {
    const client = makeFakeClient();
    client.rename = () => Promise.reject(ftpError(450, "450 busy"));
    store.set("t.bin", Buffer.from("old"));
    store.set("t.bin.fls-part", Buffer.from("new"));
    await expect(driverFor(client, "t.bin").complete([])).rejects.toMatchObject(
      { code: "Provider" }
    );
    expect(store.get("t.bin")?.toString()).toBe("old");
  });

  test("complete leaves the target alone when the staged partial is gone", async () => {
    const client = makeFakeClient();
    const realSize = client.size.bind(client);
    let sizeCalls = 0;
    client.size = (path: string) => {
      sizeCalls += 1;

      return sizeCalls === 1
        ? realSize(path)
        : Promise.reject(ftpError(550, "550 not found"));
    };

    client.rename = () => Promise.reject(ftpError(550, "550 not found"));
    store.set("t.bin", Buffer.from("old"));
    store.set("t.bin.fls-part", Buffer.from("new"));
    await expect(driverFor(client, "t.bin").complete([])).rejects.toMatchObject(
      { code: "NotFound" }
    );
    expect(store.get("t.bin")?.toString()).toBe("old");
  });

  test("an MDTM that outlasts the timeout doesn't fail the finished upload", async () => {
    const client = makeFakeClient();
    client.lastMod = () => Promise.withResolvers<never>().promise;
    const control = new UploadControl();

    const result = await new Files({ adapter: ftp({ client }) }).upload(
      "t.bin",
      "abcdefgh",
      { control, multipart: { partSize: 4 }, timeout: 50 }
    );

    expect(result).toMatchObject({ key: "t.bin", size: 8 });
    expect(control.status).toBe("completed");
    expect(store.get("t.bin")?.toString()).toBe("abcdefgh");
  });

  test("complete surfaces a transport error from the rename", async () => {
    const client = makeFakeClient();
    client.rename = () =>
      Promise.reject(
        Object.assign(new Error("connection reset"), { code: "ECONNRESET" })
      );
    store.set("t.bin.fls-part", Buffer.from("new"));
    await expect(driverFor(client, "t.bin").complete([])).rejects.toMatchObject(
      { code: "Provider" }
    );
  });

  test("keys ending in the staging suffix are reserved for writes", async () => {
    const files = newFiles();
    await files.upload("src.txt", "s");
    await expect(files.upload("x.fls-part", "x")).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/reserved/u),
    });
    await expect(files.copy("src.txt", "d/y.FLS-PART")).rejects.toThrow(
      /reserved/u
    );
    await expect(files.move("src.txt", "z.fls-part")).rejects.toThrow(
      /reserved/u
    );
    await expect(
      files.upload("r.fls-part", "data", { control: new UploadControl() })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/reserved/u),
    });
    // Reads and deletes of a stray staging file still work.
    store.set("stray.fls-part", Buffer.from("p"));
    const stray = await files.download("stray.fls-part");
    expect(await stray.text()).toBe("p");
    await files.delete("stray.fls-part");
    expect(store.has("stray.fls-part")).toBe(false);
  });

  test("metadata is rejected", async () => {
    const files = newFiles();
    await expect(
      files.upload("m.bin", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
  });

  test("cacheControl is rejected", async () => {
    const files = newFiles();
    await expect(
      files.upload("c.bin", "data", {
        cacheControl: "public",
        control: new UploadControl(),
      })
    ).rejects.toThrow(/cacheControl/u);
  });

  test("resuming a non-ftp token throws", async () => {
    const files = newFiles();

    const token = {
      bucket: "b",
      key: "x.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });

  test("resuming a mismatched key throws", async () => {
    const files = newFiles();
    const token: ResumableUploadSession = { key: "other.bin", provider: "ftp" };
    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });
});
