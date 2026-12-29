import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import type { Stats } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { createFilesRouter } from "../src/api/index.js";
import { fs as fsAdapter, mapFsError } from "../src/fs/index.js";
import { Files, FilesError, UploadControl, createFiles } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { spawnScript } from "./runtime.js";

const tmpRoots: string[] = [];

const makeRoot = async (): Promise<string> => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-fs-"));
  tmpRoots.push(root);

  return root;
};

afterAll(async () => {
  await Promise.all(
    tmpRoots.map((dir) => fsp.rm(dir, { force: true, recursive: true }))
  );
});

const drainStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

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

  const out = new Uint8Array(total);
  let offset = 0;

  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }

  return out;
};

// What an upload settles to, as a value: "stored", or the error it rejected
// with.
const settledOutcome = async (upload: Promise<unknown>): Promise<unknown> => {
  try {
    await upload;

    return "stored";
  } catch (error) {
    return error;
  }
};

// A key (`report`) with no sidecar, whose sidecar path is a folder of other
// keys.
const seedFolderAtSidecarPath = async (): Promise<Files> => {
  const root = await makeRoot();
  const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
  await files.upload("report.meta.json/page.txt", "p");
  await fsp.writeFile(path.join(root, "report"), "by hand");

  return files;
};

// With the 13 bytes a lock adds, exactly what a filesystem allows (255).
const longName = (letter: string) => `${letter.repeat(238)}.txt`;

const lockOf = (root: string, key: string) =>
  path.join(root, `${key}.lock.fls-tmp`);

// Run `during` in the middle of the next commit to `key`: the new body is in
// place, and its sidecar isn't yet.
const duringCommit = async (
  upload: () => Promise<unknown>,
  during: () => Promise<unknown>
) => {
  const bodyLanded = Promise.withResolvers<null>();
  const originalRename = fsp.rename;
  const renameSpy = spyOn(fsp, "rename");
  renameSpy.mockImplementation((async (
    ...args: Parameters<typeof fsp.rename>
  ) => {
    if (String(args[1]).endsWith(".meta.json")) {
      bodyLanded.resolve(null);
      await delay(25);
    }

    await originalRename(...args);
  }) as typeof fsp.rename);

  try {
    const uploaded = upload();
    await bodyLanded.promise;
    await during();
    await uploaded;
  } finally {
    renameSpy.mockRestore();
  }
};

const filesIn = async (root: string): Promise<string[]> => {
  const names = await fsp.readdir(root);

  return names.toSorted();
};

// Hand the first `lstat` of `target` to `during`, which can change the file
// before and after it looks.
const onFirstLstat = (
  target: string,
  during: (look: () => Promise<Stats>) => Promise<Stats>
) => {
  const originalLstat = fsp.lstat;
  let looks = 0;

  return spyOn(fsp, "lstat").mockImplementation((async (at: string) => {
    const look = () => originalLstat(at);
    looks += at === target ? 1 : 0;

    return await (at === target && looks === 1 ? during(look) : look());
  }) as typeof fsp.lstat);
};

// `pending` leaves the lock at `lock` alone, and settles once it is let go.
const expectToWaitFor = async (lock: string, pending: Promise<unknown>) => {
  const isDone = async () => {
    await pending;

    return true;
  };

  const isEarly = await Promise.race([isDone(), delay(40, false)]);
  expect(isEarly).toBe(false);
  await fsp.rm(lock);
  await pending;
};

const bodyIdIn = ({ ino, mtimeMs, size }: Stats) =>
  `${ino}-${size}-${Math.trunc(mtimeMs)}`;

const writeSidecar = (root: string, key: string, body: string, of: string) =>
  fsp.writeFile(
    path.join(root, `${key}.meta.json`),
    JSON.stringify({
      body,
      contentType: "text/plain",
      etag: `"${of}"`,
      lastModified: 1,
      metadata: { of },
    })
  );

// Run one of `steps` after each read of `key`'s sidecar, as if an upload landed
// right then.
const afterSidecarReads = (
  root: string,
  key: string,
  steps: (() => Promise<void>)[]
) => {
  const originalReadFile = fsp.readFile;
  const sidecarPath = path.join(root, `${key}.meta.json`);
  const left = [...steps];

  return spyOn(fsp, "readFile").mockImplementation((async (
    ...args: Parameters<typeof fsp.readFile>
  ) => {
    const read = await originalReadFile(...args);

    if (args[0] === sidecarPath) {
      await left.shift()?.();
    }

    return read;
  }) as typeof fsp.readFile);
};

// Has `realpath` report `target` as missing the first `times` it is asked.
const missRealpath = (target: string, times: number) => {
  const originalRealpath = fsp.realpath;
  let misses = 0;

  return spyOn(fsp, "realpath").mockImplementation((async (at: string) => {
    if (at === target && misses < times) {
      misses += 1;
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    }

    return await originalRealpath(at);
  }) as typeof fsp.realpath);
};

describe("fs adapter", () => {
  describe("construction", () => {
    test("missing root throws", () => {
      // oxlint-disable-next-line no-empty-object-type
      expect(() => fsAdapter({} as unknown as { root: string })).toThrow(
        /missing `root`/u
      );
      expect(() => fsAdapter({} as unknown as { root: string })).toThrow(
        expect.objectContaining({ code: "Invalid" })
      );
    });

    test("exposes name and resolved root", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      expect(adapter.name).toBe("fs");
      // mkdtemp on macOS returns /var/folders/... which symlinks to
      // /private/var/folders/... — both shapes are valid; just check
      // it's an absolute path that contains the temp prefix.
      expect(path.isAbsolute(adapter.root)).toBe(true);
      expect(adapter.raw.root).toBe(adapter.root);
    });

    test("relative root resolves to absolute", () => {
      const adapter = fsAdapter({ root: "./.tmp-relative-root" });
      expect(path.isAbsolute(adapter.root)).toBe(true);
    });

    test("declares its capabilities", async () => {
      const root = await makeRoot();

      for (const urlBaseUrl of [undefined, "https://static.example.com"]) {
        const caps = new Files({
          adapter: fsAdapter({ root, ...(urlBaseUrl && { urlBaseUrl }) }),
        }).capabilities;

        expect(caps.cacheControl).toBe(true);
        expect(caps.delimiter).toBe("any");
        expect(caps.metadata).toBe(true);
        expect(caps.rangeRead).toBe(true);
        expect(caps.resumable).toBe(true);
        expect(caps.serverSideCopy).toBe(true);
        // No signer: signedUploadUrl() always throws, and url() is a permanent
        // file:// or static-server URL — only the latter is a public link.
        expect(caps.signedUpload).toEqual({
          contentType: false,
          maxSize: false,
          supported: false,
        });
        expect(caps.signedUrl).toEqual({
          contentType: false,
          disposition: false,
          expiry: "none",
          supported: false,
        });
        expect(caps.publicUrl).toBe(urlBaseUrl !== undefined);
        expect(caps.uploadProgress).toBe(false);
      }
    });

    test("fails every conditional primitive before filesystem adapter I/O", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const upload = spyOn(adapter, "upload");
      const download = spyOn(adapter, "download");
      const remove = spyOn(adapter, "delete");
      const copy = spyOn(adapter, "copy");
      const files = new Files({ adapter });

      expect(files.capabilities.conditional).toEqual({
        copy: {
          atomicSourceDestination: false,
          destinationCreate: false,
          destinationReplace: false,
          sourceEtag: false,
        },
        create: false,
        delete: false,
        exactRead: false,
        multipart: { create: false, replace: false },
        replace: false,
      });

      await expect(
        files.upload("created.txt", "body", {
          condition: { type: "create" },
        })
      ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
      await expect(
        files.upload("replaced.txt", "body", {
          condition: { etag: "old-etag", type: "replace" },
        })
      ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
      await expect(
        files.download("record.txt", { condition: { etag: "read-etag" } })
      ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
      await expect(
        files.delete("record.txt", { condition: { etag: "delete-etag" } })
      ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
      await expect(
        files.copy("from.txt", "to.txt", {
          condition: {
            destination: { type: "create" },
            source: { etag: "source-etag" },
          },
        })
      ).rejects.toMatchObject({ code: "Unsupported", permanent: true });

      expect(upload).toHaveBeenCalledTimes(0);
      expect(download).toHaveBeenCalledTimes(0);
      expect(remove).toHaveBeenCalledTimes(0);
      expect(copy).toHaveBeenCalledTimes(0);
      expect(await fsp.readdir(root)).toEqual([]);
    });
  });

  describe("upload + download", () => {
    test("string body round-trips with default text/plain", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const result = await files.upload("a.txt", "hello");
      expect(result.key).toBe("a.txt");
      expect(result.size).toBe(5);
      expect(result.contentType).toBe("text/plain; charset=utf-8");
      expect(result.etag).toMatch(/^"[0-9a-f]{16}"$/u);

      const got = await files.download("a.txt");
      expect(await got.text()).toBe("hello");
      expect(got.type).toBe("text/plain; charset=utf-8");
      expect(got.etag).toBe(result.etag);
    });

    test("Uint8Array body preserves bytes exactly", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const data = randomBytes(1024);
      const bytes = new Uint8Array(data);
      await files.upload("data.bin", bytes, {
        contentType: "application/octet-stream",
      });
      const got = await files.download("data.bin");
      const out = new Uint8Array(await got.arrayBuffer());
      expect(out).toEqual(bytes);
    });

    test("Blob body preserves type when no contentType override", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const blob = new Blob(["ok"], { type: "image/png" });
      const result = await files.upload("img.png", blob);
      expect(result.contentType).toBe("image/png");
    });

    test("ArrayBuffer body uploads with default octet-stream type", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const buf = new Uint8Array([1, 2, 3, 4, 5]).buffer;
      const result = await files.upload("ab.bin", buf);
      expect(result.size).toBe(5);
      expect(result.contentType).toBe("application/octet-stream");
      const got = await files.download("ab.bin");
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(
        new Uint8Array([1, 2, 3, 4, 5])
      );
    });

    test("ArrayBufferView (DataView) body uploads bytes verbatim", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const underlying = new Uint8Array([10, 20, 30, 40, 50, 60]);
      // Slice via a view so byteOffset > 0 — verifies the adapter respects
      // offsets when copying out of the underlying buffer.
      const view = new DataView(underlying.buffer, 2, 3);
      const result = await files.upload("v.bin", view);
      expect(result.size).toBe(3);
      const got = await files.download("v.bin");
      expect(new Uint8Array(await got.arrayBuffer())).toEqual(
        new Uint8Array([30, 40, 50])
      );
    });

    test("explicit contentType overrides body-derived default", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      const result = await files.upload("a.txt", "hi", {
        contentType: "application/json",
      });

      expect(result.contentType).toBe("application/json");
    });

    test("metadata persists through sidecar", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "x", { metadata: { user: "1" } });
      const got = await files.download("a.txt");
      expect(got.metadata).toEqual({ user: "1" });
    });

    test("nested keys create directories on demand", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a/b/c/deep.txt", "hi");
      const stat = await fsp.stat(path.join(root, "a", "b", "c", "deep.txt"));
      expect(stat.isFile()).toBe(true);
    });

    test("upload writes a sidecar with the expected shape", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "hi", {
        cacheControl: "max-age=60",
        contentType: "text/plain",
        metadata: { x: "y" },
      });

      const sidecar = JSON.parse(
        await fsp.readFile(path.join(root, "a.txt.meta.json"), "utf-8")
      );

      expect(sidecar.contentType).toBe("text/plain");
      expect(sidecar.cacheControl).toBe("max-age=60");
      expect(sidecar.metadata).toEqual({ x: "y" });
      expect(typeof sidecar.etag).toBe("string");
      expect(typeof sidecar.lastModified).toBe("number");
    });

    test("ReadableStream upload writes via temp file and round-trips", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("part1-"));
          controller.enqueue(new TextEncoder().encode("part2"));
          controller.close();
        },
      });

      const result = await files.upload("streamed.txt", stream);
      expect(result.size).toBe(11);
      const got = await files.download("streamed.txt");
      expect(await got.text()).toBe("part1-part2");
    });

    test("upload overwrites in place (atomic via temp + rename)", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "first");
      await files.upload("a.txt", "second-and-longer");
      const got = await files.download("a.txt");
      expect(await got.text()).toBe("second-and-longer");
    });

    test("download as: 'stream' yields a usable ReadableStream", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("s.txt", "stream-content");
      const got = await files.download("s.txt", { as: "stream" });
      const bytes = await drainStream(got.stream());
      expect(new TextDecoder().decode(bytes)).toBe("stream-content");
    });

    test("range reads only the requested slice off disk (buffer)", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("r.txt", "0123456789");

      const got = await files.download("r.txt", {
        range: { end: 5, start: 3 },
      });

      expect(await got.text()).toBe("345");
      expect(got.size).toBe(3);
    });

    test("open-ended range streams from start to EOF", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("r.txt", "0123456789");

      const got = await files.download("r.txt", {
        as: "stream",
        range: { start: 6 },
      });

      expect(got.size).toBe(4);
      const bytes = await drainStream(got.stream());
      expect(new TextDecoder().decode(bytes)).toBe("6789");
    });

    test("download falls back when sidecar is missing", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // Hand-place a body file with no sidecar — simulates files dropped
      // into the root by hand or by another tool.
      await fsp.writeFile(path.join(root, "raw.bin"), "raw-data");
      const got = await files.download("raw.bin");
      expect(await got.text()).toBe("raw-data");
      expect(got.type).toBe("application/octet-stream");
      expect(got.etag).toBeUndefined();
    });

    test("download throws NotFound for missing key", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.download("missing.txt")).rejects.toMatchObject({
        code: "NotFound",
      });
    });
    test("concurrent same-key uploads all succeed and leave a consistent body + etag", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // Same-ms uploads used to share a `${pid}.${Date.now()}.tmp` staging
      // file: one rename ENOENTed (surfacing as a bogus NotFound) and the
      // survivor's sidecar etag came from the other call.
      const bodies = ["aaaa", "bbbb", "cccc"];

      for (let round = 0; round < 5; round += 1) {
        // eslint-disable-next-line no-await-in-loop -- rounds are sequential on purpose; each one races its own uploads.
        const results = await Promise.all(
          bodies.map((body) => files.upload("race.txt", body))
        );

        expect(results).toHaveLength(bodies.length);
        // eslint-disable-next-line no-await-in-loop -- see above
        const got = await files.download("race.txt");
        // eslint-disable-next-line no-await-in-loop -- see above
        const body = await got.text();
        expect(bodies).toContain(body);
        // eslint-disable-next-line no-await-in-loop -- see above
        const info = await files.head("race.txt");
        const hex = createHash("sha1").update(body).digest("hex").slice(0, 16);
        expect(info.etag).toBe(`"${hex}"`);
      }

      // No staging files left behind.
      const remaining = await fsp.readdir(root);
      expect(remaining.toSorted()).toEqual(["race.txt", "race.txt.meta.json"]);
    });

    test("an upload queued behind a failed same-key commit still commits", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const originalWriteFile = fsp.writeFile;
      const originalRename = fsp.rename;
      // Hold the first commit's rename until the second upload has staged its
      // sidecar (and so queued on the commit lock), then fail it.
      const queued = Promise.withResolvers<undefined>();
      let stagedSidecars = 0;
      const writeSpy = spyOn(fsp, "writeFile");
      writeSpy.mockImplementation((async (
        ...args: Parameters<typeof fsp.writeFile>
      ) => {
        await originalWriteFile(...args);

        // A body is written as bytes, a sidecar as a JSON string.
        if (typeof args[1] === "string") {
          stagedSidecars += 1;

          if (stagedSidecars === 2) {
            setTimeout(() => queued.resolve(), 0);
          }
        }
      }) as typeof fsp.writeFile);
      let renames = 0;
      const renameSpy = spyOn(fsp, "rename");
      renameSpy.mockImplementation((async (
        ...args: Parameters<typeof fsp.rename>
      ) => {
        renames += 1;

        if (renames === 1) {
          await queued.promise;
          throw Object.assign(new Error("rename denied"), { code: "EACCES" });
        }

        await originalRename(...args);
      }) as typeof fsp.rename);
      const bodies = ["first", "second"];
      let results: PromiseSettledResult<unknown>[];

      try {
        results = await Promise.allSettled(
          bodies.map((body) => adapter.upload("k.txt", body))
        );
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }

      const rejected = results.filter((r) => r.status === "rejected");
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({
        reason: { code: "Unauthorized", message: "rename denied" },
      });
      const winner = bodies[results.findIndex((r) => r.status === "fulfilled")];
      const got = await adapter.download("k.txt");
      expect(await got.text()).toBe(winner as string);

      const hex = createHash("sha1")
        .update(winner as string)
        .digest("hex")
        .slice(0, 16);

      expect(got.etag).toBe(`"${hex}"`);
    });

    test("a key whose ancestor is an existing file is rejected", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("file.txt", "x");
      await expect(
        files.upload("file.txt/child.txt", "y")
      ).rejects.toBeInstanceOf(FilesError);
    });
  });

  describe("head", () => {
    test("returns metadata without transferring the body", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("h.txt", "hi", { metadata: { a: "b" } });
      const info = await files.head("h.txt");
      expect(info.key).toBe("h.txt");
      expect(info.size).toBe(2);
      expect(info.metadata).toEqual({ a: "b" });
    });

    test("returns a plain FileInfo with no body accessors", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("h.txt", "no-body", { contentType: "text/plain" });
      const info = await files.head("h.txt");
      expect(info.contentType).toBe("text/plain");
      expect("text" in info).toBe(false);
    });

    test("head throws NotFound for missing key", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.head("nope")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    test("exists returns true for present keys and false for missing keys", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("exists.txt", "hi");
      await expect(files.exists("exists.txt")).resolves.toBe(true);
      await expect(files.exists("missing.txt")).resolves.toBe(false);
    });

    test("a directory is not an object: head/exists/download report NotFound", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a/b.txt", "hi");
      await expect(files.head("a")).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(files.exists("a")).resolves.toBe(false);
      await expect(files.download("a")).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(files.download("a", { as: "stream" })).rejects.toMatchObject(
        { code: "NotFound" }
      );
      // The file under it is untouched and still reachable.
      await expect(files.exists("a/b.txt")).resolves.toBe(true);
    });
  });

  describe("delete", () => {
    test("removes body and sidecar", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("d.txt", "x");
      await files.delete("d.txt");
      await expect(fsp.access(path.join(root, "d.txt"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      await expect(
        fsp.access(path.join(root, "d.txt.meta.json"))
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("deleting a directory's key is a no-op, never a recursive removal", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("thedir/keep.txt", "x");
      await expect(files.delete("thedir")).resolves.toBeUndefined();
      // A trailing slash names a folder outright, so it is refused before
      // touching the disk rather than treated as a key.
      await expect(files.delete("thedir/")).rejects.toMatchObject({
        code: "Invalid",
      });
      const kept = await files.download("thedir/keep.txt");
      expect(await kept.text()).toBe("x");
    });

    test("keys ending in a separator, . or .. are refused instead of aliasing a file", async () => {
      // path.resolve drops a trailing slash and folds a final `.`/`..`, so
      // `dir/` used to write a file named `dir` and `a.txt/` to address
      // (and delete) `a.txt`.
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
      await files.upload("a.txt", "keep");

      for (const key of ["dir/", "dir//", "dir/.", "dir/x/..", "a.txt/"]) {
        // eslint-disable-next-line no-await-in-loop -- sequential negative assertions per folder-shaped key
        await expect(files.upload(key, "z")).rejects.toMatchObject({
          code: "Invalid",
        });
      }

      await expect(files.head("a.txt/")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.delete("a.txt/")).rejects.toMatchObject({
        code: "Invalid",
      });
      expect(await fsp.readdir(root)).toEqual(
        expect.arrayContaining(["a.txt"])
      );
      await expect(fsp.stat(path.join(root, "dir"))).rejects.toThrow();
      const kept = await files.download("a.txt");
      expect(await kept.text()).toBe("keep");
    });

    test("deleting a key under a file is a no-op", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("plain.txt", "x");
      await expect(files.delete("plain.txt/child")).resolves.toBeUndefined();
      await expect(files.exists("plain.txt")).resolves.toBe(true);
    });

    test("deleting a key several levels under a file is a no-op too", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("plain.txt", "x");
      await expect(
        files.delete("plain.txt/child/leaf")
      ).resolves.toBeUndefined();
      await expect(
        files.delete(["plain.txt/a/b/c", "missing/a/b"])
      ).resolves.toEqual({ results: ["plain.txt/a/b/c", "missing/a/b"] });
      await expect(files.exists("plain.txt")).resolves.toBe(true);
    });

    test("writing under a file is a Conflict at any depth, never NotFound", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
      await files.upload("plain.txt", "x");
      await files.upload("src.txt", "y");

      // A file sits where each key needs a folder: the write can't succeed on
      // any attempt, and nothing the caller named is missing.
      for (const key of ["plain.txt/child", "plain.txt/child/leaf"]) {
        // eslint-disable-next-line no-await-in-loop -- sequential negative assertions per key
        await expect(files.upload(key, "z")).rejects.toMatchObject({
          code: "Conflict",
        });
        // eslint-disable-next-line no-await-in-loop -- see above
        await expect(files.copy("src.txt", key)).rejects.toMatchObject({
          code: "Conflict",
        });
        // eslint-disable-next-line no-await-in-loop -- see above
        await expect(files.move("src.txt", key)).rejects.toMatchObject({
          code: "Conflict",
        });
        // eslint-disable-next-line no-await-in-loop -- see above
        await expect(
          files.upload(key, "z", { control: new UploadControl() })
        ).rejects.toMatchObject({ code: "Conflict" });
      }

      // A source under a file is still just missing.
      await expect(
        files.move("plain.txt/child/leaf", "dst.txt")
      ).rejects.toMatchObject({ code: "NotFound" });
      await expect(files.exists("src.txt")).resolves.toBe(true);
      const entries = await fsp.readdir(root);
      expect(entries.toSorted()).toEqual([
        "plain.txt",
        "plain.txt.meta.json",
        "src.txt",
        "src.txt.meta.json",
      ]);
    });

    test("a root that is a plain file fails loudly instead of looking empty", async () => {
      const dir = await makeRoot();
      const root = path.join(dir, "not-a-dir");
      await fsp.writeFile(root, "x");
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.delete("k.txt")).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringContaining("not a directory"),
      });
    });

    test("surfaces non-ENOENT stat errors as FilesError", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      const lstat = spyOn(fsp, "lstat").mockRejectedValueOnce(
        Object.assign(new Error("io"), { code: "EIO" })
      );

      try {
        await expect(files.delete("d.txt")).rejects.toMatchObject({
          code: "Provider",
        });
      } finally {
        lstat.mockRestore();
      }
    });

    test("is idempotent on missing keys", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.delete("never-existed")).resolves.toBeUndefined();
    });
  });

  describe("copy", () => {
    test("copies body and sidecar with refreshed lastModified", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "data", { metadata: { v: "1" } });
      await files.copy("src.txt", "dst.txt");
      const got = await files.download("dst.txt");
      expect(await got.text()).toBe("data");
      expect(got.metadata).toEqual({ v: "1" });
    });

    test("copy throws NotFound when source is missing", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.copy("nope", "dst")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    test("copy creates intermediate directories at destination", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "ok");
      await files.copy("a.txt", "deep/nest/dest.txt");
      const got = await files.download("deep/nest/dest.txt");
      expect(await got.text()).toBe("ok");
    });

    test("copy replaces a destination symlink instead of writing through it", async () => {
      const root = await makeRoot();
      const outside = await makeRoot();
      const victim = path.join(outside, "victim.txt");
      const victimMeta = path.join(outside, "victim.json");
      await fsp.writeFile(victim, "untouched");
      await fsp.writeFile(victimMeta, "{}");

      try {
        await fsp.symlink(victim, path.join(root, "link.txt"));
        await fsp.symlink(victimMeta, path.join(root, "meta.txt.meta.json"));
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "EPERM" || error.code === "EACCES")
        ) {
          return;
        }

        throw error;
      }

      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "copied", { metadata: { v: "1" } });

      // Body symlink at the destination key, then a sidecar symlink.
      await files.copy("src.txt", "link.txt");
      await files.copy("src.txt", "meta.txt");

      expect(await fsp.readFile(victim, "utf-8")).toBe("untouched");
      expect(await fsp.readFile(victimMeta, "utf-8")).toBe("{}");
      const linkStat = await fsp.lstat(path.join(root, "link.txt"));
      expect(linkStat.isSymbolicLink()).toBe(false);
      const got = await files.download("link.txt");
      expect(await got.text()).toBe("copied");
      const meta = await files.head("meta.txt");
      expect(meta.metadata).toEqual({ v: "1" });
      const entries = await fsp.readdir(root);
      expect(entries.some((n) => n.endsWith(".fls-tmp"))).toBe(false);
    });

    test("copy without a source sidecar clears a stale destination sidecar", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "bare.txt"), "bare");
      await files.upload("dst.txt", "old", { metadata: { stale: "1" } });
      await files.copy("bare.txt", "dst.txt");
      const got = await files.download("dst.txt");
      expect(await got.text()).toBe("bare");
      expect(got.metadata).toBeUndefined();
      await expect(
        fsp.stat(path.join(root, "dst.txt.meta.json"))
      ).rejects.toThrow();
    });

    test("copy refuses a directory source as NotFound", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("dir/a.txt", "data");
      await expect(files.copy("dir", "dst")).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(files.exists("dst")).resolves.toBe(false);
    });

    test("copy cleans up its staging file when the commit fails", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "data");
      // A directory at the destination makes the rename fail — the same way
      // every time, so it's a Conflict, not a retryable Provider error.
      await fsp.mkdir(path.join(root, "blocker"));
      await expect(files.copy("src.txt", "blocker")).rejects.toMatchObject({
        code: "Conflict",
      });
      const entries = await fsp.readdir(root);
      expect(entries.some((n) => n.endsWith(".fls-tmp"))).toBe(false);
    });
  });

  describe("move", () => {
    test("relocates body and sidecar, removing the source", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "data", {
        contentType: "text/plain",
        metadata: { v: "1" },
      });
      await files.move("src.txt", "dst.txt");

      expect(await files.exists("src.txt")).toBe(false);
      const got = await files.download("dst.txt");
      expect(await got.text()).toBe("data");
      expect(got.type).toBe("text/plain");
      expect(got.metadata).toEqual({ v: "1" });
    });

    test("throws NotFound when source is missing", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.move("nope", "new/dst")).rejects.toMatchObject({
        code: "NotFound",
      });
      expect(await filesIn(root)).toEqual([]);
    });

    test("refuses a directory source as NotFound instead of moving the tree", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("dir/a.txt", "data");
      await expect(files.move("dir", "elsewhere")).rejects.toMatchObject({
        code: "NotFound",
      });
      await expect(files.exists("dir/a.txt")).resolves.toBe(true);
      await expect(files.exists("elsewhere/a.txt")).resolves.toBe(false);
    });

    test("moving onto a directory is a Conflict", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "data");
      await files.upload("dir/a.txt", "data");
      await expect(files.move("src.txt", "dir")).rejects.toMatchObject({
        code: "Conflict",
      });
      await expect(files.exists("src.txt")).resolves.toBe(true);
    });

    test("creates intermediate directories at destination", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "ok");
      await files.move("a.txt", "deep/nest/dest.txt");
      expect(await files.exists("a.txt")).toBe(false);
      const got = await files.download("deep/nest/dest.txt");
      expect(await got.text()).toBe("ok");
    });

    test("clears a stale destination sidecar when source has none", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const files = new Files({ adapter });
      // Destination previously held metadata; the source body is written
      // straight to disk with no sidecar.
      await files.upload("dst.txt", "old", { metadata: { stale: "yes" } });
      await fsp.writeFile(path.join(root, "src.txt"), "fresh");

      await files.move("src.txt", "dst.txt");
      const got = await files.download("dst.txt");
      expect(await got.text()).toBe("fresh");
      expect(got.metadata).toBeUndefined();
    });

    test("a sidecar that can't be moved fails the move rather than dropping its metadata", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src.txt", "data", { metadata: { v: "1" } });
      // The sidecar can't land on a folder, so nothing is moved at all.
      await fsp.mkdir(path.join(root, "dst.txt.meta.json"));
      await expect(files.move("src.txt", "dst.txt")).rejects.toMatchObject({
        code: "Conflict",
      });

      const kept = await files.download("src.txt");
      expect(await kept.text()).toBe("data");
      expect(await files.exists("dst.txt")).toBe(false);

      // The metadata is still on disk at the source sidecar, not discarded.
      const sidecar = JSON.parse(
        await fsp.readFile(path.join(root, "src.txt.meta.json"), "utf-8")
      );

      expect(sidecar.metadata).toEqual({ v: "1" });
    });
  });

  describe("list", () => {
    test("returns all uploads under root, sorted", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("b.txt", "1");
      await files.upload("a.txt", "1");
      await files.upload("c/x.txt", "1");
      const result = await files.list();
      expect(result.items.map((i) => i.key)).toEqual([
        "a.txt",
        "b.txt",
        "c/x.txt",
      ]);
    });

    test("filters by prefix", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("foo/1.txt", "1");
      await files.upload("foo/2.txt", "1");
      await files.upload("bar/1.txt", "1");
      const result = await files.list({ prefix: "foo/" });
      expect(result.items.map((i) => i.key)).toEqual([
        "foo/1.txt",
        "foo/2.txt",
      ]);
    });

    test("paginates with limit + cursor", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await Promise.all(
        ["a", "b", "c", "d", "e"].map((k) => files.upload(`${k}.txt`, "1"))
      );
      const page1 = await files.list({ limit: 2 });
      expect(page1.items.map((i) => i.key)).toEqual(["a.txt", "b.txt"]);
      expect(page1.cursor).toBe("b.txt");

      const page2 = await files.list({ cursor: page1.cursor, limit: 2 });
      expect(page2.items.map((i) => i.key)).toEqual(["c.txt", "d.txt"]);
      expect(page2.cursor).toBe("d.txt");

      const page3 = await files.list({ cursor: page2.cursor, limit: 2 });
      expect(page3.items.map((i) => i.key)).toEqual(["e.txt"]);
      expect(page3.cursor).toBeUndefined();
    });

    test("a delimiter collapses subdirectories into common prefixes", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a/1.txt", "1");
      await files.upload("a/b/2.txt", "2");
      await files.upload("a/c/3.txt", "3");
      const result = await files.list({ delimiter: "/", prefix: "a/" });
      expect(result.items.map((i) => i.key)).toEqual(["a/1.txt"]);
      expect(result.prefixes).toEqual(["a/b/", "a/c/"]);
    });

    test("skips entries that are neither files nor directories", async () => {
      if (process.platform === "win32") {
        // No FIFOs on Windows.
        return;
      }

      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "x");
      const made = spawnSync("mkfifo", [path.join(root, "pipe")]);
      expect(made.status).toBe(0);
      const { items } = await files.list();
      expect(items.map((i) => i.key)).toEqual(["a.txt"]);
      // Consistent with head(), which reports a non-file as absent.
      await expect(files.head("pipe")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    test("does not include sidecar files as items", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "x");
      const result = await files.list();
      const keys = result.items.map((i) => i.key);
      expect(keys).toContain("a.txt");
      expect(keys.some((k) => k.endsWith(".meta.json"))).toBe(false);
    });

    test("returns empty when root does not yet exist", async () => {
      const root = path.join(
        os.tmpdir(),
        `files-sdk-fs-missing-${Date.now()}-${process.pid}`
      );

      tmpRoots.push(root);
      const files = new Files({ adapter: fsAdapter({ root }) });
      const result = await files.list();
      expect(result.items).toEqual([]);
    });

    test("skips files that vanish between walk and stat (ENOENT mid-page)", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "1");
      await files.upload("b.txt", "1");
      await files.upload("c.txt", "1");
      // Walk produces all three keys; the items loop then stats each in
      // turn. Make the first stat call reject with ENOENT — that file is
      // skipped rather than failing the whole listing.
      const originalStat = fsp.stat;
      const statSpy = spyOn(fsp, "stat");
      let consumed = false;
      statSpy.mockImplementation(((p: Parameters<typeof fsp.stat>[0]) => {
        if (!consumed) {
          consumed = true;

          return Promise.reject(
            Object.assign(new Error("vanished"), { code: "ENOENT" })
          );
        }

        return originalStat(p);
      }) as typeof fsp.stat);

      try {
        const result = await files.list();
        expect(result.items.map((i) => i.key)).toEqual(["b.txt", "c.txt"]);
      } finally {
        statSpy.mockRestore();
      }
    });

    test("skips a subdirectory that vanishes mid-walk", async () => {
      // A nested ENOENT (the directory was removed between its parent's
      // readdir and its own) must not end the whole walk — only a missing
      // root lists as empty.
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a/1.txt", "1");
      await files.upload("gone/2.txt", "2");
      await files.upload("z/3.txt", "3");
      const originalReaddir = fsp.readdir;
      const readdirSpy = spyOn(fsp, "readdir");
      readdirSpy.mockImplementation(((
        p: Parameters<typeof fsp.readdir>[0],
        o: Parameters<typeof fsp.readdir>[1]
      ) =>
        String(p).endsWith(`${path.sep}gone`)
          ? Promise.reject(
              Object.assign(new Error("vanished"), { code: "ENOENT" })
            )
          : originalReaddir(p, o)) as typeof fsp.readdir);

      try {
        const result = await files.list();
        expect(result.items.map((i) => i.key)).toEqual(["a/1.txt", "z/3.txt"]);
      } finally {
        readdirSpy.mockRestore();
      }
    });

    test("a prefix reads only the folders that can hold it", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      for (const key of [
        "docs/2024/a.txt",
        "docs/2025/b.txt",
        "docs-old/c.txt",
        "other/d.txt",
      ]) {
        // eslint-disable-next-line no-await-in-loop -- order doesn't matter, one at a time is simplest
        await files.upload(key, "x");
      }

      const originalReaddir = fsp.readdir;
      const read: string[] = [];

      const readdirSpy = spyOn(fsp, "readdir").mockImplementation(((
        p: Parameters<typeof fsp.readdir>[0],
        o: Parameters<typeof fsp.readdir>[1]
      ) => {
        const folder = path.relative(root, String(p));
        read.push(folder);

        // A folder that this process may not read.
        return folder === "other"
          ? Promise.reject(
              Object.assign(new Error("permission denied"), { code: "EACCES" })
            )
          : originalReaddir(p, o);
      }) as typeof fsp.readdir);

      const listed = async (prefix: string) => {
        read.length = 0;
        const { items } = await files.list({ prefix });

        return { keys: items.map(({ key }) => key), read: read.toSorted() };
      };

      try {
        expect(await listed("docs/2024/")).toEqual({
          keys: ["docs/2024/a.txt"],
          read: ["", "docs", path.join("docs", "2024")],
        });
        expect(await listed("docs")).toEqual({
          keys: ["docs-old/c.txt", "docs/2024/a.txt", "docs/2025/b.txt"],
          read: [
            "",
            "docs",
            "docs-old",
            path.join("docs", "2024"),
            path.join("docs", "2025"),
          ].toSorted(),
        });
        expect(await listed("docs/missing/")).toEqual({
          keys: [],
          read: ["", "docs"],
        });
        await expect(files.list({ prefix: "other/" })).rejects.toMatchObject({
          code: "Unauthorized",
        });
      } finally {
        readdirSpy.mockRestore();
      }
    });

    test("surfaces non-ENOENT walk errors as FilesError", async () => {
      // Force fsp.readdir on a subdirectory to fail with EACCES by chmod'ing
      // it to 0o000. Exercises the walk's non-ENOENT throw branch and the
      // outer list() catch.
      if (process.platform === "win32" || process.getuid?.() === 0) {
        // chmod is a no-op for root on POSIX and isn't meaningful on Windows.
        return;
      }

      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("ok.txt", "hi");
      const blocked = path.join(root, "blocked");
      await fsp.mkdir(blocked);
      await fsp.writeFile(path.join(blocked, "inner.txt"), "x");
      await fsp.chmod(blocked, 0o000);

      try {
        await expect(files.list()).rejects.toBeInstanceOf(FilesError);
      } finally {
        // Restore so the afterAll cleanup can remove the tree.
        await fsp.chmod(blocked, 0o755);
      }
    });
  });

  describe("staging files", () => {
    test("in-flight staging files never surface as objects", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k.txt", "x");
      // What a crash between write and rename (or a list() racing an upload)
      // leaves behind: a body staging file and a sidecar staging file.
      await fsp.writeFile(path.join(root, "0000.fls-tmp"), "half");
      await fsp.writeFile(path.join(root, "0001.fls-tmp"), "{}");
      const { items } = await files.list();
      expect(items.map((item) => item.key)).toEqual(["k.txt"]);
      // And the suffix is reserved, so nothing can address them as a key.
      await expect(files.download("0000.fls-tmp")).rejects.toThrow(/reserved/u);
      await expect(files.upload("x.fls-tmp", "data")).rejects.toThrow(
        /reserved/u
      );
    });

    test("a long file name leaves room for the staging files", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      await files.upload(`d/${longName("a")}`, "x", { metadata: { n: "1" } });
      await files.copy(`d/${longName("a")}`, `d/${longName("b")}`);
      await files.move(`d/${longName("b")}`, `d/${longName("c")}`);
      await files.upload(`d/${longName("e")}`, "y", {
        control: new UploadControl(),
      });

      const moved = await files.download(`d/${longName("c")}`);
      expect(await moved.text()).toBe("x");
      expect(moved.metadata).toEqual({ n: "1" });
      expect(await filesIn(path.join(root, "d"))).toEqual(
        ["a", "c", "e"].flatMap((letter) => [
          longName(letter),
          `${longName(letter)}.meta.json`,
        ])
      );
    });
  });

  describe("path safety", () => {
    test("a root at the filesystem root reads files by their path under it", async () => {
      // The real root already ends in a separator ("/" or "C:\"), so the
      // under-root check must not append another one and reject every key.
      const root = await makeRoot();
      await new Files({ adapter: fsAdapter({ root }) }).upload("a.txt", "hi");
      const fsRoot = path.parse(root).root;
      const files = new Files({ adapter: fsAdapter({ root: fsRoot }) });

      const key = path
        .relative(fsRoot, path.join(root, "a.txt"))
        .split(path.sep)
        .join("/");

      const info = await files.head(key);
      expect(info.size).toBe(2);
      const got = await files.download(key);
      expect(await got.text()).toBe("hi");
    });

    test("rejects keys that escape root via ..", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.download("../outside.txt")).rejects.toMatchObject({
        code: "Invalid",
      });
    });

    test("rejects symlinks that resolve outside root", async () => {
      const root = await makeRoot();
      const outside = await makeRoot();
      const secretPath = path.join(outside, "secret.txt");
      await fsp.writeFile(secretPath, "secret");

      try {
        await fsp.symlink(secretPath, path.join(root, "link.txt"));
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "EPERM" || error.code === "EACCES")
        ) {
          return;
        }

        throw error;
      }

      const files = new Files({ adapter: fsAdapter({ root }) });

      await expect(files.download("link.txt")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.head("link.txt")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.exists("link.txt")).rejects.toMatchObject({
        code: "Invalid",
      });
    });

    test("rejects writes through a symlinked directory that resolves outside root", async () => {
      const root = await makeRoot();
      const outside = await makeRoot();

      try {
        await fsp.symlink(outside, path.join(root, "link"));
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "EPERM" || error.code === "EACCES")
        ) {
          return;
        }

        throw error;
      }

      await fsp.writeFile(path.join(outside, "victim.txt"), "v");
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("safe.txt", "ok");
      const escapes = /resolves outside adapter root/u;

      await expect(files.upload("link/escaped.txt", "pwned")).rejects.toThrow(
        escapes
      );
      // A not-yet-existing tail under the symlink is caught before mkdir.
      await expect(
        files.upload("link/deep/er/escaped.txt", "pwned")
      ).rejects.toThrow(escapes);
      await expect(files.delete("link/victim.txt")).rejects.toThrow(escapes);
      await expect(files.move("safe.txt", "link/moved.txt")).rejects.toThrow(
        escapes
      );
      await expect(files.move("link/victim.txt", "stolen.txt")).rejects.toThrow(
        escapes
      );
      await expect(files.copy("safe.txt", "link/copied.txt")).rejects.toThrow(
        escapes
      );
      await expect(
        files.upload("link/resumed.bin", "abcdefgh", {
          control: new UploadControl(),
          multipart: { partSize: 4 },
        })
      ).rejects.toThrow(escapes);

      // Nothing outside the root was touched, and the in-root file is intact.
      const outsideEntries = await fsp.readdir(outside);
      expect(outsideEntries.toSorted()).toEqual(["victim.txt"]);
      const safe = await files.download("safe.txt");
      expect(await safe.text()).toBe("ok");
    });

    test("constructor prefix rejects dot segments before fs path resolution", async () => {
      const root = await makeRoot();
      await fsp.mkdir(path.join(root, "tenant-b"), { recursive: true });
      await fsp.writeFile(path.join(root, "tenant-b", "secret.txt"), "secret");

      const files = new Files({
        adapter: fsAdapter({ root }),
        prefix: "tenant-a",
      });

      await expect(
        files.download("../tenant-b/secret.txt")
      ).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(
        files.upload("../tenant-b/pwn.txt", "pwn")
      ).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(
        fsp.readFile(path.join(root, "tenant-b", "pwn.txt"), "utf-8")
      ).rejects.toMatchObject({ code: "ENOENT" });
    });

    test("validation failures are permanent, so retries don't re-send them", async () => {
      const root = await makeRoot();
      const outside = await makeRoot();
      await fsp.writeFile(path.join(outside, "secret.txt"), "secret");
      let symlinked = true;

      try {
        await fsp.symlink(
          path.join(outside, "secret.txt"),
          path.join(root, "link.txt")
        );
      } catch (error) {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error.code === "EPERM" || error.code === "EACCES")
        ) {
          symlinked = false;
        } else {
          throw error;
        }
      }

      const adapter = fsAdapter({ root });
      let calls = 0;
      const { download } = adapter;
      adapter.download = (key, opts) => {
        calls += 1;

        return download(key, opts);
      };

      const files = new Files({ adapter });
      const retries = { backoff: () => 0, max: 3 };

      const keys = [
        "../outside.txt",
        "a/../..",
        "x.meta.json",
        ...(symlinked ? ["link.txt"] : []),
      ];

      for (const key of keys) {
        calls = 0;
        // eslint-disable-next-line no-await-in-loop -- each key's single attempt is asserted in turn
        await expect(files.download(key, { retries })).rejects.toMatchObject({
          code: "Invalid",
          permanent: true,
        });
        expect(calls).toBe(1);
      }

      // A key resolving to the root itself is permanent too.
      await expect(adapter.head("sub/..")).rejects.toMatchObject({
        code: "Invalid",
        permanent: true,
      });
    });

    test("rejects deeply traversing keys", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.upload("../../etc/passwd", "x")).rejects.toMatchObject(
        { code: "Invalid" }
      );
    });

    test("rejects absolute keys", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(files.download("/etc/passwd")).rejects.toMatchObject({
        code: "Invalid",
      });
    });

    test("rejects copy with an escaping destination", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "x");
      await expect(files.copy("a.txt", "../outside.txt")).rejects.toMatchObject(
        { code: "Invalid" }
      );
    });

    test("rejects keys that resolve to the adapter root itself", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // "." resolves to the root directory — there's no body at the root,
      // so this should be rejected before any fs operation runs.
      await expect(files.download(".")).rejects.toMatchObject({
        code: "Invalid",
      });
    });

    test("rejects keys ending in the reserved sidecar suffix", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // Otherwise upload("x.txt.meta.json", ...) would silently overwrite the
      // sidecar of "x.txt" (its contentType / etag / metadata), the key
      // would be hidden from list() because walk() filters .meta.json,
      // and delete("x.txt.meta.json") would wipe x.txt's sidecar. Reject
      // at the boundary instead.
      await expect(files.upload("x.txt.meta.json", "x")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.download("x.txt.meta.json")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.head("x.txt.meta.json")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.exists("x.txt.meta.json")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.delete("x.txt.meta.json")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(
        files.copy("a.txt", "a.txt.meta.json")
      ).rejects.toMatchObject({ code: "Invalid" });
      await expect(files.url("x.txt.meta.json")).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(
        files.signedUploadUrl("x.txt.meta.json", { expiresIn: 60 })
      ).rejects.toMatchObject({ code: "Invalid" });
    });

    test("rejects sidecar-suffix variants that alias on the host filesystem", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      // A literal `endsWith(".meta.json")` check leaves the namespace open
      // on the platforms this dev adapter mostly runs on: case-insensitive
      // volumes (APFS/NTFS) alias `x.txt.META.JSON` onto `x.txt.meta.json`,
      // Windows strips trailing dots/spaces (`x.txt.meta.json.`),
      // path.resolve folds a trailing slash (`x.txt.meta.json/`) back onto
      // the sidecar, APFS reads a long s as `s`, HFS+ skips a zero-width
      // joiner, and exFAT on macOS reads U+F029 as `.`. All of these would let
      // an upload overwrite another key's sidecar, so every variant must
      // reject.
      const variants = [
        "x.txt.META.JSON",
        "x.txt.Meta.Json",
        "x.txt.meta.json.",
        "x.txt.meta.json ",
        "x.txt.meta.json/",
        "x.txt.meta.j\u017Fon",
        "x.txt.meta.js\u200Don",
        "x.txt\uF029meta\uF029json",
        "x.txt.fl\u017F-part",
        "x.txt.fl\u017F-tmp",
      ];

      for (const variant of variants) {
        // eslint-disable-next-line no-await-in-loop -- sequential negative assertions per sidecar-collision variant
        await expect(files.upload(variant, "x")).rejects.toMatchObject({
          code: "Invalid",
        });
        // eslint-disable-next-line no-await-in-loop -- sequential negative assertions per sidecar-collision variant
        await expect(files.delete(variant)).rejects.toMatchObject({
          code: "Invalid",
        });
      }
    });

    test("keys with .meta.json elsewhere in the path are allowed", async () => {
      // The collision is at the sidecar path only — a key whose final
      // segment is not `*.meta.json` is safe. e.g. a folder named
      // `drafts.meta.json/` containing `note.txt` round-trips fine.
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("drafts.meta.json/note.txt", "hi");
      const got = await files.download("drafts.meta.json/note.txt");
      expect(await got.text()).toBe("hi");
    });
  });

  describe("url", () => {
    test("a gateway proxies an inline download instead of redirecting to file://", async () => {
      const root = await makeRoot();
      const files = createFiles({ adapter: fsAdapter({ root }) });
      await files.upload("docs/a.pdf", "hello");

      for (const extra of [
        { authorize: () => ({ disposition: "inline" as const }) },
        { authorize: () => {}, forceDownloadDisposition: false },
      ]) {
        const router = createFilesRouter({
          files,
          operations: ["download"],
          secret: "s",
          ...extra,
        });

        // oxlint-disable-next-line no-await-in-loop -- two configs checked in turn
        const res = await router.handle(
          new Request("https://app.test/api/files?op=download&key=docs/a.pdf")
        );

        expect(res.status).toBe(200);
        expect(res.headers.get("location")).toBeNull();
        // oxlint-disable-next-line no-await-in-loop -- body of the response above
        expect(await res.text()).toBe("hello");
      }
    });

    test("a gateway redirects to the urlBaseUrl link when one is configured", async () => {
      const root = await makeRoot();

      const files = createFiles({
        adapter: fsAdapter({ root, urlBaseUrl: "https://static.example.com" }),
      });

      await files.upload("docs/a.pdf", "hello");

      const router = createFilesRouter({
        authorize: () => ({ disposition: "inline" as const }),
        files,
        operations: ["download"],
        secret: "s",
      });

      const res = await router.handle(
        new Request("https://app.test/api/files?op=download&key=docs/a.pdf")
      );

      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe(
        "https://static.example.com/docs/a.pdf"
      );
    });

    test("returns a file:// URL by default", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const files = new Files({ adapter });
      await files.upload("a.txt", "x");
      const u = await files.url("a.txt");
      expect(u.startsWith("file://")).toBe(true);
      expect(u.endsWith("/a.txt")).toBe(true);
    });

    test("uses urlBaseUrl when configured", async () => {
      const root = await makeRoot();

      const files = new Files({
        adapter: fsAdapter({ root, urlBaseUrl: "http://localhost:3000/files" }),
      });

      await files.upload("a/b.txt", "x");
      const u = await files.url("a/b.txt");
      expect(u).toBe("http://localhost:3000/files/a/b.txt");
    });

    test("trims trailing slash on urlBaseUrl", async () => {
      const root = await makeRoot();

      const files = new Files({
        adapter: fsAdapter({
          root,
          urlBaseUrl: "http://localhost:3000/files/",
        }),
      });

      const u = await files.url("a.txt");
      expect(u).toBe("http://localhost:3000/files/a.txt");
    });

    test("throws on responseContentDisposition with urlBaseUrl", async () => {
      const root = await makeRoot();

      const files = new Files({
        adapter: fsAdapter({ root, urlBaseUrl: "http://localhost:3000/files" }),
      });

      await expect(
        files.url("a.txt", { responseContentDisposition: "attachment" })
      ).rejects.toMatchObject({ code: "Unsupported" });
      await expectDispositionRefusal(
        files.url("a.txt", { responseContentDisposition: "attachment" })
      );
    });

    test("throws on responseContentDisposition without urlBaseUrl", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(
        files.url("a.txt", { responseContentDisposition: "attachment" })
      ).rejects.toMatchObject({ code: "Unsupported" });
      await expectDispositionRefusal(
        files.url("a.txt", { responseContentDisposition: "attachment" })
      );
    });

    for (const urlBaseUrl of [undefined, "http://localhost:3000/files"]) {
      test(`refuses expiresIn: the URL is always permanent (urlBaseUrl: ${urlBaseUrl})`, async () => {
        const root = await makeRoot();

        const files = new Files({
          adapter: fsAdapter({ root, ...(urlBaseUrl && { urlBaseUrl }) }),
        });

        await files.upload("a.txt", "x");
        await expect(
          files.url("a.txt", { expiresIn: 60 })
        ).rejects.toMatchObject({
          code: "Unsupported",
          message: expect.stringMatching(/expiresIn/u),
        });
      });
    }
  });

  describe("signedUploadUrl", () => {
    test("throws without urlBaseUrl", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await expect(
        files.signedUploadUrl("a.txt", { expiresIn: 60 })
      ).rejects.toMatchObject({ code: "Unsupported" });
    });

    test("throws even with urlBaseUrl because upload controls are not signed", async () => {
      const root = await makeRoot();

      const files = new Files({
        adapter: fsAdapter({
          root,
          urlBaseUrl: "http://localhost:3000/upload",
        }),
      });

      await expect(
        files.signedUploadUrl("a.txt", {
          contentType: "text/plain",
          expiresIn: 60,
          maxSize: 1024,
        })
      ).rejects.toMatchObject({ code: "Unsupported" });
    });

    test("validates key path even without urlBaseUrl", async () => {
      const root = await makeRoot();

      const files = new Files({
        adapter: fsAdapter({
          root,
          urlBaseUrl: "http://localhost:3000/upload",
        }),
      });

      await expect(
        files.signedUploadUrl("../escape", { expiresIn: 60 })
      ).rejects.toMatchObject({ code: "Invalid" });
    });
  });

  describe("error mapping", () => {
    test("mapFsError preserves FilesError instances", () => {
      const original = new FilesError("Conflict", "boom");
      expect(mapFsError(original)).toBe(original);
    });

    test("classifies ENOENT as NotFound", () => {
      const err = Object.assign(new Error("nope"), { code: "ENOENT" });
      expect(mapFsError(err).code).toBe("NotFound");
    });

    test("classifies EACCES as Unauthorized", () => {
      const err = Object.assign(new Error("denied"), { code: "EACCES" });
      expect(mapFsError(err).code).toBe("Unauthorized");
    });

    test("classifies EEXIST as Conflict", () => {
      const err = Object.assign(new Error("exists"), { code: "EEXIST" });
      expect(mapFsError(err).code).toBe("Conflict");
    });

    test("classifies a directory in a file's place as Conflict, not retryable Provider", () => {
      for (const code of ["EISDIR", "ENOTEMPTY", "ERR_FS_EISDIR"]) {
        const mapped = mapFsError(Object.assign(new Error(code), { code }));
        expect(mapped.code).toBe("Conflict");
      }
    });

    test("classifies unknown codes as Provider", () => {
      const err = Object.assign(new Error("???"), { code: "EWHATEVER" });
      expect(mapFsError(err).code).toBe("Provider");
    });

    test("classifies err.code that isn't a string as Provider", () => {
      // numeric `code` (libuv sometimes attaches one) shouldn't match the
      // string-based classifier — falls through to Provider.
      const err = Object.assign(new Error("weird"), { code: 42 });
      expect(mapFsError(err).code).toBe("Provider");
    });

    test("classifies an error with no code field as Provider", () => {
      expect(mapFsError(new Error("plain")).code).toBe("Provider");
    });

    test("non-Error values fall back to the default message", () => {
      const mapped = mapFsError("string thrown");
      expect(mapped.code).toBe("Provider");
      expect(mapped.message).toBe("fs error");
    });
  });

  describe("sidecar resilience", () => {
    test("download falls through to defaults when sidecar JSON is missing fields", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "x.bin"), "data");
      // Sidecar parses but is missing the required keys — adapter should
      // treat it as if there were no sidecar at all.
      await fsp.writeFile(
        path.join(root, "x.bin.meta.json"),
        JSON.stringify({ unrelated: true })
      );
      const got = await files.download("x.bin");
      expect(await got.text()).toBe("data");
      expect(got.type).toBe("application/octet-stream");
      expect(got.etag).toBeUndefined();
    });

    test("download surfaces sidecar JSON parse errors as Provider", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "x.bin"), "data");
      await fsp.writeFile(path.join(root, "x.bin.meta.json"), "{not json");
      await expect(files.download("x.bin")).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("list surfaces a corrupt sidecar instead of skipping the key", async () => {
      // Only a vanished file (ENOENT) is skipped mid-page; any other per-key
      // failure fails the listing.
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("a.txt", "fine");
      await fsp.writeFile(path.join(root, "x.bin"), "data");
      await fsp.writeFile(path.join(root, "x.bin.meta.json"), "{not json");
      await expect(files.list()).rejects.toMatchObject({ code: "Provider" });
    });

    test("a folder named like a key's sidecar is not that key's sidecar", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
      await files.upload("other.txt", "o");
      // `report.meta.json/` is an ordinary folder here; it also happens to
      // sit at the path where the key `report` keeps its sidecar.
      await files.upload("report.meta.json/page.txt", "p");
      await fsp.writeFile(path.join(root, "report"), "by hand");

      const { items } = await files.list();
      expect(items.map((item) => item.key)).toEqual([
        "other.txt",
        "report",
        "report.meta.json/page.txt",
      ]);
      expect(await files.head("report")).toMatchObject({
        contentType: "application/octet-stream",
        size: 7,
      });
      const body = await files.download("report");
      expect(await body.text()).toBe("by hand");

      // The sidecar can't be written, so the upload is refused before the
      // body is replaced rather than failing with the new body in place.
      await expect(files.upload("report", "v2")).rejects.toMatchObject({
        code: "Conflict",
      });
      const kept = await files.download("report");
      expect(await kept.text()).toBe("by hand");
      const entries = await fsp.readdir(root);
      expect(entries.some((name) => name.endsWith(".fls-tmp"))).toBe(false);
    });
  });

  describe("writes racing on one key", () => {
    // Bun's `realpath` on Linux reports `ENOENT` for a file that is replaced
    // while it looks. This test can only catch that there, so the two below it
    // fake the miss.
    test("a key that is being overwritten is never reported missing", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("hot", "body");
      const reading = new AbortController();

      const overwrite = async () => {
        while (!reading.signal.aborted) {
          // eslint-disable-next-line no-await-in-loop -- one upload after another is the point
          await files.upload("hot", "body");
        }
      };

      const writers = [overwrite(), overwrite()];

      try {
        const until = Date.now() + 500;

        while (Date.now() < until) {
          // eslint-disable-next-line no-await-in-loop -- each round races new uploads
          const [isThere, info, file] = await Promise.all([
            files.exists("hot"),
            files.head("hot"),
            files.download("hot"),
            files.copy("hot", "copied"),
          ]);

          expect(isThere).toBe(true);
          expect(info.size).toBe(4);
          // eslint-disable-next-line no-await-in-loop -- see above
          expect(await file.text()).toBe("body");
        }
      } finally {
        reading.abort();
        await Promise.all(writers);
      }
    });

    test("a path that realpath misses is looked up again while the file is there", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "body");
      const realpathSpy = missRealpath(path.join(root, "k"), 3);

      try {
        expect(await files.exists("k")).toBe(true);
      } finally {
        realpathSpy.mockRestore();
      }
    });

    test("a path that realpath never finds is given up on", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "body");
      const target = path.join(root, "k");
      const realpathSpy = missRealpath(target, Infinity);

      try {
        await expect(files.head("k")).rejects.toMatchObject({
          code: "NotFound",
        });
        const tries = realpathSpy.mock.calls.filter(([at]) => at === target);
        expect(tries).toHaveLength(50);
      } finally {
        realpathSpy.mockRestore();
      }
    });

    test("an upload during a delete keeps its own metadata", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "old", { contentType: "text/csv" });
      const bodyRemoved = Promise.withResolvers<null>();
      const originalRm = fsp.rm;
      const rmSpy = spyOn(fsp, "rm");
      // Leave a gap between the body's removal and the sidecar's.
      rmSpy.mockImplementation((async (...args: Parameters<typeof fsp.rm>) => {
        await originalRm(...args);

        if (path.basename(String(args[0])) === "k") {
          bodyRemoved.resolve(null);
          await delay(25);
        }
      }) as typeof fsp.rm);

      try {
        const deleted = files.delete("k");
        await bodyRemoved.promise;
        await files.upload("k", "new", { contentType: "text/html" });
        await deleted;
      } finally {
        rmSpy.mockRestore();
      }

      const got = await files.download("k");
      expect(await got.text()).toBe("new");
      expect(got.type).toBe("text/html");
    });

    test("an upload during a move onto its key never mixes the two", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src", "moved", { contentType: "text/csv" });
      const bodyMoved = Promise.withResolvers<null>();
      const originalRename = fsp.rename;
      const renameSpy = spyOn(fsp, "rename");
      // Leave a gap between the body's rename and the sidecar's.
      renameSpy.mockImplementation((async (
        ...args: Parameters<typeof fsp.rename>
      ) => {
        await originalRename(...args);

        if (path.basename(String(args[0])) === "src") {
          bodyMoved.resolve(null);
          await delay(25);
        }
      }) as typeof fsp.rename);

      try {
        const moved = files.move("src", "k");
        await bodyMoved.promise;
        await files.upload("k", "uploaded", { contentType: "text/html" });
        await moved;
      } finally {
        renameSpy.mockRestore();
      }

      const got = await files.download("k");
      expect(await got.text()).toBe("uploaded");
      expect(got.type).toBe("text/html");
    });

    test("a move into a folder that doesn't exist yet holds its key's lock", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("src", "moved");
      const originalRename = fsp.rename;
      const renameSpy = spyOn(fsp, "rename");
      const locked: boolean[] = [];

      renameSpy.mockImplementation((async (
        ...args: Parameters<typeof fsp.rename>
      ) => {
        const names = await filesIn(path.join(root, "new"));
        locked.push(names.includes("k.lock.fls-tmp"));
        await originalRename(...args);
      }) as typeof fsp.rename);

      try {
        await files.move("src", "new/k");
      } finally {
        renameSpy.mockRestore();
      }

      // The body's rename, then the sidecar's.
      expect(locked).toEqual([true, true]);
      expect(await filesIn(path.join(root, "new"))).toEqual([
        "k",
        "k.meta.json",
      ]);
    });

    test("opposite moves and a move onto itself don't deadlock", async () => {
      const root = await makeRoot();
      // The adapter itself: `Files` handles a same-key move on its own.
      const adapter = fsAdapter({ root });
      await adapter.upload("a", "a");
      await adapter.upload("b", "b");
      const move = adapter.move?.bind(adapter);
      await move?.("a", "a");
      // Whichever runs first leaves the other's source replaced or in place.
      await Promise.all([move?.("a", "b"), move?.("b", "a")]);
      const { items } = await adapter.list();
      expect(items).toHaveLength(1);
    });

    test("opposite moves spelled in two cases take their locks in one order", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const move = adapter.move?.bind(adapter);
      const originalOpen = fsp.open;
      const locked: string[] = [];

      const seed = async () => {
        // Two files on macOS and Windows, four on Linux.
        for (const key of ["p", "q", "P", "Q"]) {
          // eslint-disable-next-line no-await-in-loop -- one at a time is simplest
          await adapter.upload(key, key);
        }
      };

      await seed();

      const openSpy = spyOn(fsp, "open").mockImplementation(((
        ...args: Parameters<typeof fsp.open>
      ) => {
        locked.push(path.basename(String(args[0])).toLowerCase());

        return originalOpen(...args);
      }) as typeof fsp.open);

      try {
        await move?.("P", "q");
        await move?.("Q", "p");
      } finally {
        openSpy.mockRestore();
      }

      expect(locked).toEqual([
        "p.lock.fls-tmp",
        "q.lock.fls-tmp",
        "p.lock.fls-tmp",
        "q.lock.fls-tmp",
      ]);

      // Waiting for each other's lock would outlast the test.
      await seed();
      await Promise.all([move?.("P", "q"), move?.("Q", "p")]);
    });
  });

  describe("a body and its metadata", () => {
    test("reads during an upload never mix two versions", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "old", { metadata: { v: "old" } });

      await duringCommit(
        () => files.upload("k", "newer", { metadata: { v: "newer" } }),
        async () => {
          const [info, buffered, streamed, listed] = await Promise.all([
            files.head("k"),
            files.download("k"),
            files.download("k", { as: "stream" }),
            files.list(),
          ]);

          expect(info).toMatchObject({ metadata: { v: "newer" }, size: 5 });

          for (const file of [buffered, streamed]) {
            expect(file.metadata).toEqual({ v: "newer" });
            // eslint-disable-next-line no-await-in-loop -- two bodies, one after the other
            expect(await file.text()).toBe("newer");
          }

          expect(listed.items).toMatchObject([{ etag: info.etag, size: 5 }]);
        }
      );
    });

    test("a copy during an upload to its source never mixes two versions", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "old", { metadata: { v: "old" } });
      const originalCopy = fsp.copyFile;
      const copySpy = spyOn(fsp, "copyFile");
      // Replace the source once its old body has been copied.
      copySpy.mockImplementationOnce((async (
        ...args: Parameters<typeof fsp.copyFile>
      ) => {
        await originalCopy(...args);
        await files.upload("k", "newer", { metadata: { v: "newer" } });
      }) as typeof fsp.copyFile);

      try {
        await files.copy("k", "copy");
        expect(copySpy).toHaveBeenCalledTimes(2);
      } finally {
        copySpy.mockRestore();
      }

      const copy = await files.download("copy");
      expect(copy.metadata).toEqual({ v: "newer" });
      expect(await copy.text()).toBe("newer");
    });

    test("a streamed body stays the version that was asked for", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "old body");
      const whole = await files.download("k", { as: "stream" });

      const part = await files.download("k", {
        as: "stream",
        range: { end: 2, start: 0 },
      });

      await files.upload("k", "replaced");
      expect(await whole.text()).toBe("old body");
      expect(await part.text()).toBe("old");
    });

    test("another process's uploads never mix with this one's", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });

      const writer = spawnScript("fixtures/fs-writer.ts", [root, "2"]);
      const exited = once(writer, "exit");
      writer.stderr.pipe(process.stderr, { end: false });

      const lengths = new Set<number>();
      const mine = Buffer.alloc(1000, "1");

      try {
        // eslint-disable-next-line no-await-in-loop -- the other process is starting
        while (!(await files.exists("hot"))) {
          // eslint-disable-next-line no-await-in-loop -- see above
          await delay(5);
        }

        const until = Date.now() + 500;

        while (Date.now() < until) {
          // eslint-disable-next-line no-await-in-loop -- each read follows an upload
          await files.upload("hot", mine, { metadata: { id: "1" } });
          // eslint-disable-next-line no-await-in-loop -- see above
          const file = await files.download("hot");
          // eslint-disable-next-line no-await-in-loop -- see above
          const text = await file.text();
          expect(text).toHaveLength(Number(file.metadata?.id) * 1000);
          expect(text[0]).toBe(file.metadata?.id);
          lengths.add(text.length);
        }
      } finally {
        writer.stdin.end();
        await exited;
      }

      expect(lengths).toContain(1000);
      expect(await filesIn(root)).toEqual(["hot", "hot.meta.json"]);
    });

    test("an upload waits for the process holding the lock", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(lockOf(root, "k"), "");
      let settled = false;

      const upload = async () => {
        await files.upload("k", "body");
        settled = true;
      };

      const pending = upload();
      await delay(30);
      expect(settled).toBe(false);
      await fsp.rm(lockOf(root, "k"));
      await pending;
      expect(await filesIn(root)).toEqual(["k", "k.meta.json"]);
    });

    test("a lock left by a process that died is taken over", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(lockOf(root, "k"), "");
      const longAgo = new Date(Date.now() - 60_000);
      await fsp.utimes(lockOf(root, "k"), longAgo, longAgo);
      await files.upload("k", "body");
      expect(await filesIn(root)).toEqual(["k", "k.meta.json"]);
    });

    test("a lock let go during a look isn't taken from its next holder", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const lock = lockOf(root, "k");
      await fsp.writeFile(lock, "");

      const lstatSpy = onFirstLstat(lock, async (look) => {
        await fsp.rm(lock);

        try {
          return await look();
        } finally {
          await fsp.writeFile(lock, "");
        }
      });

      try {
        await expectToWaitFor(lock, files.upload("k", "body"));
      } finally {
        lstatSpy.mockRestore();
      }

      expect(await filesIn(root)).toEqual(["k", "k.meta.json"]);
    });

    test("a dead lock that another process took over isn't taken from it", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const lock = lockOf(root, "k");
      await fsp.writeFile(lock, "");
      const longAgo = new Date(Date.now() - 60_000);
      await fsp.utimes(lock, longAgo, longAgo);

      const lstatSpy = onFirstLstat(lock, async (look) => {
        const stats = await look();
        await fsp.rm(lock);
        await fsp.writeFile(lock, "");

        return stats;
      });

      try {
        await expectToWaitFor(lock, files.upload("k", "body"));
      } finally {
        lstatSpy.mockRestore();
      }

      expect(await filesIn(root)).toEqual(["k", "k.meta.json"]);
    });

    test("a new body with a deleted one's inode number doesn't get its metadata", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "k"), "one");
      await fsp.writeFile(path.join(root, "next"), "two");
      const next = bodyIdIn(await fsp.stat(path.join(root, "next")));
      await writeSidecar(root, "k", next, "one");

      const readSpy = afterSidecarReads(root, "k", [
        async () => {
          await fsp.rename(path.join(root, "next"), path.join(root, "k"));
          await writeSidecar(root, "k", next, "two");
        },
      ]);

      try {
        const got = await files.download("k");
        expect([await got.text(), got.metadata?.of]).toEqual(["two", "two"]);
      } finally {
        readSpy.mockRestore();
      }
    });

    test("metadata that changed between two reads is read again", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "k"), "body");
      const id = bodyIdIn(await fsp.stat(path.join(root, "k")));
      await writeSidecar(root, "k", "earlier", "earlier");

      const readSpy = afterSidecarReads(root, "k", [
        () => writeSidecar(root, "k", "previous", "previous"),
        () => writeSidecar(root, "k", id, "body"),
      ]);

      try {
        const info = await files.head("k");
        expect(info.metadata).toEqual({ of: "body" });
      } finally {
        readSpy.mockRestore();
      }
    });

    test("a file moved away and back around each look keeps its metadata", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "body", { metadata: { of: "body" } });
      const originalReadFile = fsp.readFile;
      const sidecarPath = path.join(root, "k.meta.json");
      let looks = 0;

      // Both looks find the body, and neither finds its sidecar.
      const readSpy = spyOn(fsp, "readFile").mockImplementation((async (
        ...args: Parameters<typeof fsp.readFile>
      ) => {
        looks += args[0] === sidecarPath ? 1 : 0;

        if (args[0] !== sidecarPath || looks > 2) {
          return await originalReadFile(...args);
        }

        await files.move("k", "away");

        try {
          return await originalReadFile(...args);
        } finally {
          await files.move("away", "k");
        }
      }) as typeof fsp.readFile);

      try {
        const got = await files.download("k");
        expect([await got.text(), got.metadata]).toEqual([
          "body",
          { of: "body" },
        ]);
      } finally {
        readSpy.mockRestore();
      }
    });

    test("a folder in the way of the lock doesn't block uploads", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // As new as a lock that is held.
      await files.upload("k.lock.fls-tmp/x", "in the way");
      await files.upload("k", "body");
      const got = await files.download("k");
      expect(await got.text()).toBe("body");
      expect(await files.exists("k.lock.fls-tmp/x")).toBe(true);
    });

    test("a dead lock that can't be removed doesn't block uploads", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const lock = lockOf(root, "k");
      await fsp.writeFile(lock, "");
      const longAgo = new Date(Date.now() - 60_000);
      await fsp.utimes(lock, longAgo, longAgo);
      const originalRm = fsp.rm;

      const rmSpy = spyOn(fsp, "rm").mockImplementation(((
        ...args: Parameters<typeof fsp.rm>
      ) =>
        args[0] === lock
          ? Promise.reject(
              Object.assign(new Error("not permitted"), { code: "EPERM" })
            )
          : originalRm(...args)) as typeof fsp.rm);

      try {
        await files.upload("k", "body");
      } finally {
        rmSpy.mockRestore();
      }

      const got = await files.download("k");
      expect(await got.text()).toBe("body");
    });

    test("a commit that outlives its lock leaves the next holder's alone", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      const now = spyOn(Date, "now");

      try {
        await duringCommit(
          () => files.upload("k", "body"),
          () => {
            const later = performance.timeOrigin + performance.now() + 60_000;
            now.mockImplementation(() => later);

            return Promise.resolve();
          }
        );
      } finally {
        now.mockRestore();
      }

      expect(await fsp.readdir(root)).toContain("k.lock.fls-tmp");
    });

    test("metadata from an older version or a restored backup still counts", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await files.upload("k", "body", { metadata: { v: "1" } });
      // Copying the folder makes a new file of every body.
      const restored = await makeRoot();
      await fsp.cp(root, restored, { recursive: true });
      const elsewhere = new Files({ adapter: fsAdapter({ root: restored }) });
      expect(await elsewhere.head("k")).toMatchObject({ metadata: { v: "1" } });
      const sidecarPath = path.join(root, "k.meta.json");

      const { body, ...older } = JSON.parse(
        await fsp.readFile(sidecarPath, "utf-8")
      );

      expect(body).toBeString();
      await fsp.writeFile(sidecarPath, JSON.stringify(older));
      expect(await files.head("k")).toMatchObject({ metadata: { v: "1" } });
    });

    test("a read gives up on a lock that is never released", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.writeFile(path.join(root, "k"), "no sidecar");
      await fsp.writeFile(lockOf(root, "k"), "");
      expect(await files.head("k")).toMatchObject({ size: 10 });
    });

    test("a move that only changes a key's case doesn't deadlock", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      await adapter.upload("a.txt", "body", { metadata: { v: "1" } });
      await adapter.move?.("a.txt", "A.txt");
      const moved = await adapter.download("A.txt");
      expect(await moved.text()).toBe("body");
      expect(moved.metadata).toEqual({ v: "1" });
    });
  });

  describe("a folder at the sidecar path", () => {
    test("delete removes the file and leaves the folder alone", async () => {
      const files = await seedFolderAtSidecarPath();
      await files.delete("report");
      // Deleting a missing key stays a no-op there too.
      await files.delete("report");
      const { items } = await files.list();
      expect(items.map((item) => item.key)).toEqual([
        "report.meta.json/page.txt",
      ]);
    });

    test("move takes only the file and clears a stale destination sidecar", async () => {
      const files = await seedFolderAtSidecarPath();
      await files.upload("moved", "old", { metadata: { stale: "yes" } });
      await files.move("report", "moved");
      const { items } = await files.list();
      expect(items.map((item) => item.key)).toEqual([
        "moved",
        "report.meta.json/page.txt",
      ]);
      const moved = await files.head("moved");
      expect(moved.metadata).toBeUndefined();
    });
  });

  describe("upload failure cleanup", () => {
    test("an aborted stream upload releases the body and writes nothing", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const controller = new AbortController();
      let release: (() => void) | undefined;
      let cancelled = false;

      // One chunk now, the rest only once the test releases it — after the
      // abort, the way a slow source keeps producing past a timeout.
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
        async pull(streamController) {
          streamController.enqueue(new TextEncoder().encode("part"));
          // oxlint-disable-next-line promise/avoid-new -- resolved by the test below
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          streamController.close();
        },
      });

      const upload = adapter.upload("late.txt", body, {
        signal: controller.signal,
      });

      // Settled into a value up front: the upload can't finish until the test
      // releases the body below.
      const outcome = settledOutcome(upload);
      await delay(10);
      controller.abort(new Error("timed out upstream"));
      await delay(10);
      release?.();
      expect(await outcome).toMatchObject({ aborted: true, code: "Provider" });
      expect(cancelled).toBe(true);
      await delay(10);
      expect(await adapter.exists("late.txt")).toBe(false);
      expect(await fsp.readdir(root)).toEqual([]);
    });

    test("a buffered upload aborted while its body is read writes nothing", async () => {
      const root = await makeRoot();
      const adapter = fsAdapter({ root });
      const controller = new AbortController();
      const body = new Blob(["late"]);
      const readBody = body.arrayBuffer.bind(body);
      // Abort while the Blob is being read, before the adapter stages a byte.
      spyOn(body, "arrayBuffer").mockImplementation(async () => {
        const bytes = await readBody();
        controller.abort();

        return bytes;
      });
      await expect(
        adapter.upload("late.txt", body, { signal: controller.signal })
      ).rejects.toMatchObject({ aborted: true });
      expect(await adapter.exists("late.txt")).toBe(false);
    });

    test("buffer upload surfaces and cleans up when rename fails", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      // Pre-create a directory at the destination — rename(file → dir) fails
      // with EISDIR/EPERM, and the temp file should still get cleaned up.
      await fsp.mkdir(path.join(root, "blocker"));
      await expect(files.upload("blocker", "x")).rejects.toMatchObject({
        code: "Conflict",
      });
      const remaining = await fsp.readdir(root);
      // No staging leftovers — bestEffortRm should have removed both the
      // body and the sidecar staging files.
      expect(remaining.some((n) => n.endsWith(".fls-tmp"))).toBe(false);
      expect(remaining.some((n) => n.endsWith(".meta.json"))).toBe(false);
    });

    test("stream upload surfaces and cleans up when rename fails", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.mkdir(path.join(root, "blocker"));

      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("payload"));
          c.close();
        },
      });

      await expect(files.upload("blocker", stream)).rejects.toBeInstanceOf(
        FilesError
      );
      const remaining = await fsp.readdir(root);
      expect(remaining.some((n) => n.endsWith(".fls-tmp"))).toBe(false);
      expect(remaining.some((n) => n.endsWith(".meta.json"))).toBe(false);
    });

    test("a failed cleanup never masks the commit error", async () => {
      const root = await makeRoot();
      const files = new Files({ adapter: fsAdapter({ root }) });
      await fsp.mkdir(path.join(root, "blocker"));
      const rmSpy = spyOn(fsp, "rm");
      rmSpy.mockImplementation((() =>
        Promise.reject(
          Object.assign(new Error("rm busy"), { code: "EBUSY" })
        )) as typeof fsp.rm);

      try {
        // The rename onto the directory is the real failure (Conflict); the
        // staging-file removals that follow also fail, and are swallowed.
        await expect(files.upload("blocker", "x")).rejects.toMatchObject({
          code: "Conflict",
        });
        expect(rmSpy).toHaveBeenCalled();
      } finally {
        rmSpy.mockRestore();
      }
    });
  });
});

// Plant `target` as a symlink at `linkPath`; false where the platform won't
// let this process create one (Windows without developer mode).
const plantSymlink = async (
  target: string,
  linkPath: string
): Promise<boolean> => {
  try {
    await fsp.symlink(target, linkPath);

    return true;
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      (error.code === "EPERM" || error.code === "EACCES")
    ) {
      return false;
    }

    throw error;
  }
};

const adoptedDriver = (root: string, key: string) => {
  const driver = fsAdapter({ root }).resumableUpload?.(key, {});

  if (driver?.mode !== "offset") {
    throw new Error("expected an offset driver");
  }

  driver.adopt({
    contentType: "application/octet-stream",
    key,
    provider: "fs",
    tempPath: path.join(root, `${key}.fls-part`),
  });

  return driver;
};

// Answer every positional write to a partial with `write`, which gets the real
// one to call with fewer bytes.
const onPartialWrite = (
  write: (
    take: (bytes: number) => Promise<{ bytesWritten: number }>,
    length: number
  ) => Promise<{ bytesWritten: number }>
) => {
  const originalOpen = fsp.open;

  return spyOn(fsp, "open").mockImplementation((async (
    ...args: Parameters<typeof fsp.open>
  ) => {
    const handle = await originalOpen(...args);

    if (String(args[0]).endsWith(".fls-part")) {
      const original = handle.write.bind(handle);

      spyOn(handle, "write").mockImplementation(((
        data: Uint8Array,
        start: number,
        length: number,
        position: number
      ) =>
        write(
          (bytes) => original(data, start, bytes, position),
          length
        )) as unknown as typeof handle.write);
    }

    return handle;
  }) as typeof fsp.open);
};

describe("fs resumable uploads", () => {
  test("fresh upload writes the file and a sidecar", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    const control = new UploadControl();

    const result = await files.upload("big.bin", "abcdefghijkl", {
      contentType: "text/plain",
      control,
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(control.status).toBe("completed");
    const got = await files.download("big.bin");
    expect(await got.text()).toBe("abcdefghijkl");
    expect(got.type).toBe("text/plain");
    expect(got.etag).toBeDefined();
    // The partial file is gone once complete renames it into place.
    await expect(
      fsp.stat(path.join(root, "big.bin.fls-part"))
    ).rejects.toThrow();
  });

  test("completing reads the partial in pieces and hashes all of it", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    const body = randomBytes(2 * 1024 * 1024 + 5);
    const whole = await files.upload("whole.bin", body);
    const originalOpen = fsp.open;

    const open = spyOn(fsp, "open").mockImplementation((async (
      ...args: Parameters<typeof fsp.open>
    ) => {
      const handle = await originalOpen(...args);

      // What Node answers for a file over 2 GiB.
      spyOn(handle, "readFile").mockRejectedValue(
        Object.assign(new Error("File size is greater than 2 GiB"), {
          code: "ERR_FS_FILE_TOO_LARGE",
        })
      );

      return handle;
    }) as typeof fsp.open);

    try {
      const result = await files.upload("pieces.bin", body, {
        control: new UploadControl(),
      });

      expect(result.size).toBe(body.byteLength);
      expect(result.etag).toBe(whole.etag);
    } finally {
      open.mockRestore();
    }
  });

  test("a write that stops short is carried on from where it stopped", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });

    const open = onPartialWrite((take, length) => take(Math.min(length, 3)));

    try {
      const result = await files.upload("short.bin", "abcdefghijkl", {
        control: new UploadControl(),
        multipart: { partSize: 8 },
      });

      expect(result.size).toBe(12);
    } finally {
      open.mockRestore();
    }

    const stored = await files.download("short.bin");
    expect(await stored.text()).toBe("abcdefghijkl");
  });

  test("a disk that fills up mid-chunk fails the upload and keeps the old file", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
    await files.upload("full.bin", "previous");
    let room = 6;

    const open = onPartialWrite(async (take, length) => {
      if (room === 0) {
        throw Object.assign(new Error("ENOSPC: no space left on device"), {
          code: "ENOSPC",
        });
      }

      const bytes = Math.min(length, room);
      room -= bytes;

      return await take(bytes);
    });

    try {
      await expect(
        files.upload("full.bin", "abcdefghijkl", {
          control: new UploadControl(),
          multipart: { partSize: 4 },
        })
      ).rejects.toMatchObject({
        cause: { code: "ENOSPC" },
        code: "Provider",
      });
    } finally {
      open.mockRestore();
    }

    const stored = await files.download("full.bin");
    expect(await stored.text()).toBe("previous");
  });

  test("a write that takes nothing fails instead of looping", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
    const open = onPartialWrite((take) => take(0));

    try {
      await expect(
        files.upload("stuck.bin", "abcdefghijkl", {
          control: new UploadControl(),
        })
      ).rejects.toThrow("made no progress");
    } finally {
      open.mockRestore();
    }

    expect(await files.exists("stuck.bin")).toBe(false);
  });

  test("resumes in a new adapter instance from the persisted token", async () => {
    const root = await makeRoot();
    const writer = new Files({ adapter: fsAdapter({ root }) });
    const control = new UploadControl();
    const paused = Promise.withResolvers<undefined>();

    const pending = writer
      .upload("r.bin", "abcdefghijkl", {
        control,
        multipart: { concurrency: 1, partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 4) {
            control.pause();
            paused.resolve();
          }
        },
      })
      .catch(() => {
        // Abandoned — a "new process" resumes below.
      });

    // The first part is real disk I/O, so wait for it rather than for a tick.
    await paused.promise;
    const token = structuredClone(control.toJSON()) as ResumableUploadSession;
    expect(token.provider).toBe("fs");

    // A fresh adapter on the same root resumes from the partial file on disk.
    const resumer = new Files({ adapter: fsAdapter({ root }) });

    const result = await resumer.upload("r.bin", "abcdefghijkl", {
      control: UploadControl.from(token),
      multipart: { concurrency: 1, partSize: 4 },
    });

    expect(result.size).toBe(12);
    const got = await resumer.download("r.bin");
    expect(await got.text()).toBe("abcdefghijkl");
    await control.abort();
    await pending;
  });

  test("a pause during the last chunk can still be aborted", async () => {
    const files = new Files({ adapter: fsAdapter({ root: await makeRoot() }) });
    const control = new UploadControl();
    const paused = Promise.withResolvers<undefined>();
    await files.upload("a.txt", "old");

    const pending = files.upload("a.txt", "newer", {
      control,
      onProgress: ({ loaded }) => {
        if (loaded === 5) {
          control.pause();
          paused.resolve();
        }
      },
    });

    await paused.promise;
    await Bun.sleep(5);
    expect(control.status).toBe("paused");
    const aborted = expect(pending).rejects.toMatchObject({ aborted: true });
    await control.abort();
    await aborted;
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("old");
  });

  test("a paused partial does not show up in list()", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    const control = new UploadControl();
    const paused = Promise.withResolvers<undefined>();

    const pending = files
      .upload("hidden.bin", "abcdefghijkl", {
        control,
        multipart: { concurrency: 1, partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 4) {
            control.pause();
            paused.resolve();
          }
        },
      })
      .catch(() => {
        // Abandoned below.
      });

    // The first part is real disk I/O, so wait for it rather than for a tick.
    await paused.promise;
    const { items } = await files.list();
    expect(items.map((item) => item.key)).not.toContain("hidden.bin.fls-part");
    await control.abort();
    await pending;
  });

  test("abort deletes the partial file", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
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
    await expect(fsp.stat(path.join(root, "a.bin.fls-part"))).rejects.toThrow();
  });

  test("metadata and cacheControl land in the sidecar on complete", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    await files.upload("m.bin", "abcdefgh", {
      cacheControl: "max-age=60",
      control: new UploadControl(),
      metadata: { v: "1" },
      multipart: { partSize: 4 },
    });
    const info = await files.head("m.bin");
    expect(info.metadata).toEqual({ v: "1" });

    const sidecar = JSON.parse(
      await fsp.readFile(path.join(root, "m.bin.meta.json"), "utf-8")
    );

    expect(sidecar.cacheControl).toBe("max-age=60");
    expect(sidecar.metadata).toEqual({ v: "1" });
  });

  test("probe surfaces a non-ENOENT stat failure instead of restarting at zero", async () => {
    const root = await makeRoot();
    // An ancestor that is a regular file makes the partial's stat fail with
    // ENOTDIR: not "no partial yet", so it must not read as offset 0.
    await fsp.writeFile(path.join(root, "sub"), "file, not a directory");
    const driver = adoptedDriver(root, "sub/x.bin");
    const failure = driver.probe();
    await expect(failure).rejects.toBeInstanceOf(FilesError);
    await expect(failure).rejects.toMatchObject({ code: "NotFound" });
  });

  test("uses the default part size when multipart is unset", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });

    const result = await files.upload("d.bin", "hello", {
      control: new UploadControl(),
    });

    expect(result.size).toBe(5);
    const got = await files.download("d.bin");
    expect(await got.text()).toBe("hello");
  });

  test("resuming a token whose partial was cleaned up restarts from zero", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });

    // The partial file never existed, so probe reports offset 0 and the upload
    // re-sends every chunk, creating the partial on first write.
    const token: ResumableUploadSession = {
      contentType: "text/plain",
      key: "z.bin",
      provider: "fs",
      tempPath: path.join(root, "z.bin.fls-part"),
    };

    const result = await files.upload("z.bin", "abcdefghijkl", {
      control: UploadControl.from(token),
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    const got = await files.download("z.bin");
    expect(await got.text()).toBe("abcdefghijkl");
  });

  test("a partial removed mid-upload fails instead of leaving a hole of zeros", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }), retries: 0 });
    let removed = false;

    await expect(
      files.upload("r.bin", "abcdefghijkl", {
        control: new UploadControl(),
        multipart: { partSize: 4 },
        onProgress: ({ loaded }) => {
          if (loaded === 8 && !removed) {
            removed = true;
            rmSync(path.join(root, "r.bin.fls-part"));
          }
        },
      })
    ).rejects.toThrow(/made no progress/u);

    expect(removed).toBe(true);
    expect(await files.exists("r.bin")).toBe(false);
  });

  test("resuming a token for a different key throws", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });

    const token: ResumableUploadSession = {
      contentType: "text/plain",
      key: "other.bin",
      provider: "fs",
      tempPath: path.join(root, "other.bin.fls-part"),
    };

    await expect(
      files.upload("mine.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/does not match/u);
  });

  test("resuming a token with a doctored tempPath throws", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    // A persisted token is outside the trust boundary: a tempPath pointing
    // anywhere but `<root>/<key>.fls-part` must be rejected, or uploadAt/
    // complete/discard would write, rename, and delete at that path.
    const outside = path.join(root, "..", "escape.fls-part");

    const token: ResumableUploadSession = {
      contentType: "text/plain",
      key: "mine.bin",
      provider: "fs",
      tempPath: outside,
    };

    await expect(
      files.upload("mine.bin", "data", {
        control: UploadControl.from(token),
        multipart: { partSize: 4 },
      })
    ).rejects.toThrow(/temp path does not match/u);
    await expect(fsp.stat(outside)).rejects.toThrow();
  });

  test("resuming a non-fs token throws", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });

    const token = {
      bucket: "b",
      key: "a.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("a.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });

  test("begin replaces a symlink planted at the partial instead of writing through it", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const victim = path.join(outside, "victim.txt");
    await fsp.writeFile(victim, "SECRET-CONTENT");

    if (!(await plantSymlink(victim, path.join(root, "victim.fls-part")))) {
      return;
    }

    const files = new Files({ adapter: fsAdapter({ root }) });

    const result = await files.upload("victim", "hello", {
      control: new UploadControl(),
    });

    expect(result.size).toBe(5);
    // The outside file is neither truncated nor overwritten, and what landed
    // at the key is a regular file holding the upload.
    expect(await fsp.readFile(victim, "utf-8")).toBe("SECRET-CONTENT");
    const stat = await fsp.lstat(path.join(root, "victim"));
    expect(stat.isSymbolicLink()).toBe(false);
    const landed = await files.download("victim");
    expect(await landed.text()).toBe("hello");
  });

  test("a resumed chunk refuses to write through a symlinked partial", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const victim = path.join(outside, "victim.txt");
    await fsp.writeFile(victim, "SECRET-CONTENT");

    if (!(await plantSymlink(victim, path.join(root, "r.bin.fls-part")))) {
      return;
    }

    // An adopted session skips begin(), so uploadAt is the first write.
    const failure = adoptedDriver(root, "r.bin").uploadAt({
      data: new TextEncoder().encode("XX"),
      isLast: false,
      offset: 0,
      total: 4,
    });

    await expect(failure).rejects.toMatchObject({ code: "Conflict" });
    expect(await fsp.readFile(victim, "utf-8")).toBe("SECRET-CONTENT");
  });

  test("complete refuses a symlink planted at the partial after the last chunk", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const victim = path.join(outside, "victim.txt");
    await fsp.writeFile(victim, "SECRET-CONTENT");

    if (!(await plantSymlink(victim, path.join(root, "c.bin.fls-part")))) {
      return;
    }

    await expect(
      adoptedDriver(root, "c.bin").complete([])
    ).rejects.toMatchObject({ code: "Conflict" });
    // Nothing was renamed into place at the key.
    await expect(fsp.lstat(path.join(root, "c.bin"))).rejects.toThrow();
  });

  test("abortUpload never removes a partial through a folder symlinked outside the root", async () => {
    const root = await makeRoot();
    const outside = await makeRoot();
    const victim = path.join(outside, "x.bin.fls-part");
    await fsp.writeFile(victim, "someone else's partial");

    if (!(await plantSymlink(outside, path.join(root, "link")))) {
      return;
    }

    const files = new Files({ adapter: fsAdapter({ root }) });
    // A persisted token is outside the trust boundary; its key resolves
    // through the link, like the writes that are already refused.
    await expect(
      files.abortUpload("link/x.bin", {
        contentType: "application/octet-stream",
        key: "link/x.bin",
        provider: "fs",
        tempPath: path.join(root, "link", "x.bin.fls-part"),
      })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(await fsp.readFile(victim, "utf-8")).toBe("someone else's partial");
  });

  test("an O_NOFOLLOW refusal (ELOOP) is a permanent Conflict", () => {
    const loop = Object.assign(new Error("ELOOP: too many symbolic links"), {
      code: "ELOOP",
    });

    expect(mapFsError(loop)).toMatchObject({ code: "Conflict" });
  });

  test("a key ending in the reserved partial suffix is rejected", async () => {
    const root = await makeRoot();
    const files = new Files({ adapter: fsAdapter({ root }) });
    await expect(files.upload("x.fls-part", "data")).rejects.toThrow(
      /reserved/u
    );
  });

  test("uploadAt classifies filesystem errors like every other method", async () => {
    const root = await makeRoot();
    // An ancestor that is a regular file makes the partial's open() fail
    // with ENOTDIR — which must surface as a mapped FilesError, not raw.
    await fsp.writeFile(path.join(root, "sub"), "file, not a directory");
    const adapter = fsAdapter({ root });
    const key = "sub/x.bin";
    const driver = adapter.resumableUpload?.(key, {});

    if (driver?.mode !== "offset") {
      throw new Error("expected an offset driver");
    }

    driver.adopt({
      contentType: "application/octet-stream",
      key,
      provider: "fs",
      tempPath: path.join(root, "sub", "x.bin.fls-part"),
    });

    const failure = driver.uploadAt({
      data: new Uint8Array([1, 2, 3]),
      isLast: true,
      offset: 0,
      total: 3,
    });

    await expect(failure).rejects.toBeInstanceOf(FilesError);
    await expect(failure).rejects.toMatchObject({ code: "NotFound" });
  });
});
