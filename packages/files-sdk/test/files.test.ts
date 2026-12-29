import { describe, expect, mock, spyOn, test } from "bun:test";

import {
  createStoredFile,
  Files,
  FilesError,
  handlers,
  UploadControl,
} from "../src/index.js";
import type {
  Adapter,
  AdapterCapabilities,
  AdapterDeleteManyOptions,
  Body,
  DeleteManyOptions,
  DownloadOptions,
  FilesPlugin,
  ListOptions,
  OperationOptions,
  UploadOptions,
  UploadProgress,
} from "../src/index.js";
import { countingStream } from "../src/internal/core.js";
import { FOLD_PROVIDER_EVENT } from "../src/internal/events.js";
import { fakeAdapter, withCapabilities } from "./fake-adapter.js";

const streamOf = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }

      controller.close();
    },
  });

describe("Files class", () => {
  test("upload + download round-trip", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    const result = await files.upload("a.txt", "hello", {
      contentType: "text/plain",
      metadata: { user: "1" },
    });

    expect(result.key).toBe("a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toBeTruthy();

    const got = await files.download("a.txt");
    expect(got.key).toBe("a.txt");
    expect(got.size).toBe(5);
    expect(await got.text()).toBe("hello");
    expect(got.metadata).toEqual({ user: "1" });
  });

  test("download yields a StoredFile with body accessors", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("data.bin", new Uint8Array([1, 2, 3, 4]));
    const got = await files.download("data.bin");
    const buf = await got.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(new Uint8Array([1, 2, 3, 4]));
    const blob = await got.blob();
    expect(blob.size).toBe(4);
  });

  test("download supports streaming consumer via stream()", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("s.txt", "stream-me");
    const got = await files.download("s.txt");
    const reader = got.stream().getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        chunks.push(value);
      }
    }

    expect(chunks.length).toBeGreaterThan(0);
  });

  test("download forwards a byte range to a supporting adapter", async () => {
    const files = new Files({ adapter: fakeAdapter({ supportsRange: true }) });
    await files.upload("r.txt", "0123456789");
    const got = await files.download("r.txt", { range: { end: 4, start: 2 } });
    // Inclusive end: bytes 2..4 → "234", and size reflects the slice.
    expect(await got.text()).toBe("234");
    expect(got.size).toBe(3);
  });

  test("download with an open-ended range reads to EOF", async () => {
    const files = new Files({ adapter: fakeAdapter({ supportsRange: true }) });
    await files.upload("r.txt", "0123456789");
    const got = await files.download("r.txt", { range: { start: 7 } });
    expect(await got.text()).toBe("789");
    expect(got.size).toBe(3);
  });

  test("download with a range throws on an adapter without range support", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("r.txt", "0123456789");
    await expect(
      files.download("r.txt", { range: { start: 0 } })
    ).rejects.toThrow(/range downloads are not supported/u);
  });

  test("download rejects a malformed byte range before hitting the adapter", async () => {
    const files = new Files({ adapter: fakeAdapter({ supportsRange: true }) });
    await files.upload("r.txt", "0123456789");
    await expect(
      files.download("r.txt", { range: { start: -1 } })
    ).rejects.toThrow(/range\.start must be a non-negative integer/u);
    await expect(
      files.download("r.txt", { range: { start: 1.5 } })
    ).rejects.toThrow(/range\.start must be a non-negative integer/u);
    await expect(
      files.download("r.txt", { range: { end: 2, start: 5 } })
    ).rejects.toThrow(/range\.end must be an integer/u);
    await expect(
      files.download("r.txt", { range: { end: 4.5, start: 0 } })
    ).rejects.toThrow(/range\.end must be an integer/u);
  });

  test("head returns metadata-only StoredFile", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("h.txt", "x");
    const info = await files.head("h.txt");
    expect(info.key).toBe("h.txt");
    expect(info.size).toBe(1);
  });

  test("exists returns true for present keys and false for missing ones", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("e.txt", "x");
    expect(await files.exists("e.txt")).toBe(true);
    expect(await files.exists("missing.txt")).toBe(false);
  });

  test("delete removes the object", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("d.txt", "x");
    expect(adapter.has("d.txt")).toBe(true);
    await files.delete("d.txt");
    expect(adapter.has("d.txt")).toBe(false);
  });

  test("delete overload: string resolves void, array resolves a result", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("one.txt", "x");
    await files.upload("two.txt", "y");

    // String form resolves to void.
    const single = await files.delete("one.txt");
    expect(single).toBeUndefined();
    expect(adapter.has("one.txt")).toBe(false);

    // Array form resolves to a structured DeleteManyResult.
    const many = await files.delete(["two.txt"]);
    expect(many).toEqual({ results: ["two.txt"] });
    expect(adapter.has("two.txt")).toBe(false);
  });

  test("delete (array) removes multiple objects", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");
    await files.upload("c.txt", "c");

    const result = await files.delete(["a.txt", "b.txt", "c.txt"]);

    expect(result).toEqual({ results: ["a.txt", "b.txt", "c.txt"] });
    expect(adapter.has("a.txt")).toBe(false);
    expect(adapter.has("b.txt")).toBe(false);
    expect(adapter.has("c.txt")).toBe(false);
  });

  test("delete (array) returns per-key errors and continues when stopOnError is false", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("ok-1.txt", "1");
    await files.upload("ok-2.txt", "2");

    const result = await files.delete(
      ["ok-1.txt", "fail/a.txt", "ok-2.txt", "fail/b.txt"],
      { stopOnError: false }
    );

    expect(result.results).toEqual(["ok-1.txt", "ok-2.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual([
      "fail/a.txt",
      "fail/b.txt",
    ]);
    expect(adapter.has("ok-1.txt")).toBe(false);
    expect(adapter.has("ok-2.txt")).toBe(false);
  });

  test("delete (array) stops on the first error when stopOnError is true", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("ok-1.txt", "1");
    await files.upload("ok-2.txt", "2");

    const result = await files.delete(["ok-1.txt", "fail/a.txt", "ok-2.txt"], {
      stopOnError: true,
    });

    expect(result.results).toEqual(["ok-1.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual(["fail/a.txt"]);
    expect(adapter.has("ok-2.txt")).toBe(true);
  });

  test("delete (array) with stopOnError skips the native batch, with or without plugins", async () => {
    const passthrough: FilesPlugin = {
      name: "passthrough",
      wrap: (op, next) => next(op),
    };

    for (const plugins of [[], [passthrough]]) {
      const base = fakeAdapter();
      let batches = 0;

      // The fake always has a native batch; the `Adapter` type marks it optional.
      const nativeBatch = base.deleteMany as NonNullable<
        typeof base.deleteMany
      >;

      const adapter: Adapter = {
        ...base,
        deleteMany: (keys, opts) => {
          batches += 1;

          return nativeBatch(keys, opts);
        },
      };

      const files = new Files({ adapter, plugins });
      // eslint-disable-next-line no-await-in-loop -- each setup is checked on its own
      await files.upload(["a.txt", "b.txt"].map((key) => ({ body: key, key })));

      // eslint-disable-next-line no-await-in-loop -- each setup is checked on its own
      const result = await files.delete(["a.txt", "fail/x", "b.txt"], {
        stopOnError: true,
      });

      expect(result).toEqual({
        errors: [{ error: expect.any(FilesError), key: "fail/x" }],
        results: ["a.txt"],
      });
      expect(base.has("b.txt")).toBe(true);
      expect(batches).toBe(0);
    }
  });

  test("delete (array) with stopOnError deletes up to an invalid key, with or without plugins", async () => {
    const passthrough: FilesPlugin = {
      name: "passthrough",
      wrap: (op, next) => next(op),
    };

    for (const plugins of [[], [passthrough]]) {
      const adapter = fakeAdapter();
      const files = new Files({ adapter, plugins });
      // eslint-disable-next-line no-await-in-loop -- each setup is checked on its own
      await files.upload(["a.txt", "b.txt"].map((key) => ({ body: key, key })));

      // eslint-disable-next-line no-await-in-loop -- each setup is checked on its own
      const result = await files.delete(["a.txt", "", "b.txt"], {
        stopOnError: true,
      });

      // Keys are validated in turn, so the key ahead of the invalid one is
      // deleted and the run stops there — not before any delete.
      expect(result.results).toEqual(["a.txt"]);
      expect(result.errors).toEqual([
        { error: expect.objectContaining({ code: "Invalid" }), key: "" },
      ]);
      expect(adapter.has("a.txt")).toBe(false);
      expect(adapter.has("b.txt")).toBe(true);
    }
  });

  test("delete (array) returns validation errors without skipping valid keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("ok.txt", "1");

    const result = await files.delete(["", "ok.txt", "foo\0bar"], {
      stopOnError: false,
    });

    expect(result.results).toEqual(["ok.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual(["", "foo\0bar"]);
  });

  test("delete (array) applies the configured prefix but reports caller keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "uploads" });
    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");

    const result = await files.delete(["a.txt", "b.txt"]);

    // Result reflects the keys the caller passed, not the prefixed paths.
    expect(result).toEqual({ results: ["a.txt", "b.txt"] });
    expect(adapter.has("uploads/a.txt")).toBe(false);
    expect(adapter.has("uploads/b.txt")).toBe(false);
  });

  test("delete (array) falls back to per-key delete and forwards stopOnError", async () => {
    const base = fakeAdapter();
    // Drop the native bulk path so delete([...]) uses the fallback.
    const { deleteMany: _omitted, ...rest } = base;
    const attempted: string[] = [];

    const adapter: Adapter = {
      ...rest,
      delete(key: string) {
        attempted.push(key);

        if (key.startsWith("fail/")) {
          return Promise.reject(new FilesError("Provider", `nope: ${key}`));
        }

        return base.delete(key);
      },
    };

    const files = new Files({ adapter });

    const result = await files.delete(["ok-1.txt", "fail/x.txt", "ok-2.txt"], {
      stopOnError: true,
    });

    expect(result.results).toEqual(["ok-1.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual(["fail/x.txt"]);
    // stopOnError must short-circuit the fallback: ok-2.txt is never attempted.
    expect(attempted).toEqual(["ok-1.txt", "fail/x.txt"]);
  });

  test("delete (array) fallback bounds concurrency and preserves order", async () => {
    const base = fakeAdapter();
    // Drop the native bulk path so delete([...]) uses the worker pool.
    const { deleteMany: _omitted, ...rest } = base;
    let inFlight = 0;
    let maxInFlight = 0;

    const adapter: Adapter = {
      ...rest,
      async delete(key: string) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        // Yield so overlapping workers pile up before any settles.
        await Promise.resolve();
        await Promise.resolve();
        inFlight -= 1;

        if (key.startsWith("fail/")) {
          throw new FilesError("Provider", `nope: ${key}`);
        }

        await base.delete(key);
      },
    };

    const files = new Files({ adapter });

    const keys = [
      "a.txt",
      "fail/b.txt",
      "c.txt",
      "d.txt",
      "fail/e.txt",
      "f.txt",
    ];

    const result = await files.delete(keys, { concurrency: 2 });

    expect(result.results).toEqual(["a.txt", "c.txt", "d.txt", "f.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual([
      "fail/b.txt",
      "fail/e.txt",
    ]);
    // Never more than the configured limit in flight, but it did run > 1 at
    // once (otherwise concurrency would be meaningless).
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  test("delete (array) orders errors by input position across validation and provider failures", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("ok.txt", "1");

    const result = await files.delete(
      ["fail/a.txt", "", "ok.txt", "fail/b.txt", "x\0y"],
      { stopOnError: false }
    );

    expect(result.results).toEqual(["ok.txt"]);
    // A provider failure, two invalid keys, and another provider failure —
    // all reported in the original input order, not grouped by source.
    expect(result.errors?.map((item) => item.key)).toEqual([
      "fail/a.txt",
      "",
      "fail/b.txt",
      "x\0y",
    ]);
  });

  test("upload (array) stores many and returns results in input order", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });

    const result = await files.upload([
      { body: "a", contentType: "text/plain", key: "a.txt" },
      { body: "b", key: "b.txt" },
      { body: new Uint8Array([1, 2, 3]), key: "c.txt" },
    ]);

    expect(result.results.map((u) => u.key)).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
    expect(result.errors).toBeUndefined();
    expect(result.results[0]?.contentType).toBe("text/plain");
    expect(adapter.has("a.txt")).toBe(true);
    expect(adapter.has("c.txt")).toBe(true);
  });

  test("upload (array) collects per-item errors without throwing", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });

    const result = await files.upload([
      { body: "x", key: "ok.txt" },
      { body: "y", key: "" },
      { body: "z", key: "foo\0bar" },
    ]);

    expect(result.results.map((u) => u.key)).toEqual(["ok.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["", "foo\0bar"]);
  });

  test("upload (array) applies the prefix but reports caller keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "uploads" });

    const result = await files.upload([
      { body: "a", key: "a.txt" },
      { body: "b", key: "b.txt" },
    ]);

    expect(result.results.map((u) => u.key)).toEqual(["a.txt", "b.txt"]);
    expect(adapter.has("uploads/a.txt")).toBe(true);
    expect(adapter.has("uploads/b.txt")).toBe(true);
  });

  test("upload (array) forwards per-item multipart to the adapter", async () => {
    const base = fakeAdapter();
    const seen: { key: string; multipart: unknown }[] = [];

    const adapter: Adapter = {
      ...base,
      upload(key, body, opts) {
        seen.push({ key, multipart: opts?.multipart });

        return base.upload(key, body, opts);
      },
    };

    const files = new Files({ adapter });

    await files.upload([
      { body: "a", key: "a.txt", multipart: true },
      { body: "b", key: "b.txt", multipart: { partSize: 8 * 1024 * 1024 } },
      { body: "c", key: "c.txt" },
    ]);

    expect(seen).toEqual([
      { key: "a.txt", multipart: true },
      { key: "b.txt", multipart: { partSize: 8 * 1024 * 1024 } },
      { key: "c.txt", multipart: undefined },
    ]);
  });

  test("upload (array) stops on the first error when stopOnError is true", async () => {
    const base = fakeAdapter();
    const attempted: string[] = [];

    const adapter: Adapter = {
      ...base,
      upload(key: string, body, opts) {
        attempted.push(key);

        if (key.startsWith("fail/")) {
          return Promise.reject(new FilesError("Provider", `nope: ${key}`));
        }

        return base.upload(key, body, opts);
      },
    };

    const files = new Files({ adapter });

    const result = await files.upload(
      [
        { body: "1", key: "ok-1.txt" },
        { body: "2", key: "fail/x.txt" },
        { body: "3", key: "ok-2.txt" },
      ],
      { stopOnError: true }
    );

    expect(result.results.map((u) => u.key)).toEqual(["ok-1.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["fail/x.txt"]);
    // stopOnError short-circuits: ok-2.txt is never attempted.
    expect(attempted).toEqual(["ok-1.txt", "fail/x.txt"]);
  });

  test("download (array) returns files in order and collects misses", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("a.txt", "aa");
    await files.upload("c.txt", "cccc");

    const result = await files.download(["a.txt", "missing.txt", "c.txt"]);

    expect(result.results.map((f) => f.key)).toEqual(["a.txt", "c.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["missing.txt"]);
    expect(await result.results[0]?.text()).toBe("aa");
  });

  test("download (array) applies the prefix but reports caller keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "p" });
    await files.upload("a.txt", "a");

    const result = await files.download(["a.txt", "missing.txt"]);

    expect(result.results.map((f) => f.key)).toEqual(["a.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["missing.txt"]);
  });

  test("download (array) bounds concurrency and preserves order", async () => {
    const base = fakeAdapter();
    let inFlight = 0;
    let maxInFlight = 0;

    const adapter: Adapter = {
      ...base,
      async download(key: string, opts) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await Promise.resolve();
        await Promise.resolve();
        inFlight -= 1;

        return base.download(key, opts);
      },
    };

    const files = new Files({ adapter });
    const keys = ["a", "b", "c", "d", "e", "f"];
    await Promise.all(keys.map((key) => files.upload(key, key)));

    const result = await files.download(keys, { concurrency: 2 });

    expect(result.results.map((f) => f.key)).toEqual(keys);
    expect(maxInFlight).toBeLessThanOrEqual(2);
    expect(maxInFlight).toBeGreaterThan(1);
  });

  test("head (array) returns metadata files and collects misses", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("a.txt", "aa");
    await files.upload("b.txt", "bbb");

    const result = await files.head(["a.txt", "missing.txt", "b.txt"]);

    expect(result.results.map((f) => f.key)).toEqual(["a.txt", "b.txt"]);
    expect(result.results.map((f) => f.size)).toEqual([2, 3]);
    expect(result.errors?.map((e) => e.key)).toEqual(["missing.txt"]);
  });

  test("exists (array) splits existing and missing in input order", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("a.txt", "a");
    await files.upload("c.txt", "c");

    const result = await files.exists(["a.txt", "b.txt", "c.txt", "d.txt"]);

    expect(result).toEqual({
      existing: ["a.txt", "c.txt"],
      missing: ["b.txt", "d.txt"],
    });
  });

  test("exists (array) collects hard errors separately from missing", async () => {
    const base = fakeAdapter();

    const adapter: Adapter = {
      ...base,
      exists(key: string, opts) {
        if (key.startsWith("fail/")) {
          return Promise.reject(new FilesError("Unauthorized", `nope: ${key}`));
        }

        return base.exists(key, opts);
      },
    };

    const files = new Files({ adapter });
    await files.upload("a.txt", "a");

    const result = await files.exists(["a.txt", "missing.txt", "fail/x.txt"]);

    expect(result.existing).toEqual(["a.txt"]);
    expect(result.missing).toEqual(["missing.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["fail/x.txt"]);
  });

  test("exists (array) applies the prefix but reports caller keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "p" });
    await files.upload("a.txt", "a");

    const result = await files.exists(["a.txt", "b.txt"]);

    expect(result).toEqual({ existing: ["a.txt"], missing: ["b.txt"] });
    expect(adapter.has("p/a.txt")).toBe(true);
  });

  test("bulk forms accept an empty array", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    expect(await files.upload([])).toEqual({ results: [] });
    expect(await files.download([])).toEqual({ results: [] });
    expect(await files.head([])).toEqual({ results: [] });
    expect(await files.exists([])).toEqual({ existing: [], missing: [] });
  });

  test("copy duplicates an object", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("from.txt", "payload");
    await files.copy("from.txt", "to.txt");
    const got = await files.download("to.txt");
    expect(await got.text()).toBe("payload");
  });

  test("file handle binds operations to one key", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const file = files.file("handle.txt");

    expect(file.key).toBe("handle.txt");
    expect(await file.exists()).toBe(false);

    const uploaded = await file.upload("hello", { contentType: "text/plain" });
    expect(uploaded.key).toBe("handle.txt");
    expect(await file.exists()).toBe(true);

    const meta = await file.head();
    expect(meta.key).toBe("handle.txt");
    expect(meta.contentType).toBe("text/plain");

    const downloaded = await file.download();
    expect(await downloaded.text()).toBe("hello");

    const url = await file.url({ expiresIn: 60 });
    expect(url).toContain("handle.txt");
    expect(url).toContain("expires=60");

    const signed = await file.signedUploadUrl({ expiresIn: 60 });
    expect(signed.method).toBe("PUT");

    await file.delete();
    expect(await file.exists()).toBe(false);
  });

  test("file handle supports copy helpers", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const source = files.file("source.txt");
    await source.upload("payload");

    await source.copyTo("copy.txt");
    const copied = await files.download("copy.txt");
    expect(await copied.text()).toBe("payload");

    const mirror = files.file("mirror.txt");
    await mirror.copyFrom("copy.txt");
    const mirrored = await mirror.download();
    expect(await mirrored.text()).toBe("payload");
  });

  test("move relocates an object via copy+delete fallback", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    await files.upload("from.txt", "payload");

    await files.move("from.txt", "to.txt");

    expect(adapter.has("from.txt")).toBe(false);
    const got = await files.download("to.txt");
    expect(await got.text()).toBe("payload");
  });

  test("a retried move repeats only the delete that failed", async () => {
    const base = fakeAdapter();
    let copies = 0;
    let deletes = 0;

    const adapter = {
      ...base,
      copy: (from: string, to: string) => {
        copies += 1;

        return base.copy(from, to);
      },
      delete: async (key: string) => {
        deletes += 1;
        await base.delete(key);

        // The delete went through, but its response didn't arrive.
        if (deletes === 1) {
          throw new FilesError("Provider", "socket hang up");
        }
      },
    };

    const files = new Files({ adapter, retries: { backoff: () => 0, max: 2 } });
    await files.upload("from.txt", "payload");
    await files.move("from.txt", "to.txt");

    expect({ copies, deletes }).toEqual({ copies: 1, deletes: 2 });
    expect(await files.exists("from.txt")).toBe(false);
    expect(await files.exists("to.txt")).toBe(true);
  });

  test("a retried move is done when the source is already gone", async () => {
    const base = fakeAdapter();
    let deletes = 0;

    // Like Appwrite, which refuses to delete a file it doesn't have.
    const adapter = {
      ...base,
      delete: async (key: string) => {
        deletes += 1;

        if (!base.has(key)) {
          throw new FilesError("NotFound", `No such file: ${key}`);
        }

        await base.delete(key);

        throw new FilesError("Provider", "socket hang up");
      },
    };

    const files = new Files({ adapter, retries: { backoff: () => 0, max: 2 } });
    await files.upload("from.txt", "payload");
    await files.move("from.txt", "to.txt");

    expect(deletes).toBe(2);
    expect(base.has("from.txt")).toBe(false);
    expect(base.has("to.txt")).toBe(true);
  });

  test("a move whose first delete finds no source fails", async () => {
    const base = fakeAdapter();

    const adapter = {
      ...base,
      delete: () => Promise.reject(new FilesError("NotFound", "No such file")),
    };

    const files = new Files({ adapter, retries: { backoff: () => 0, max: 2 } });
    await files.upload("from.txt", "payload");

    await expect(files.move("from.txt", "to.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("a move aborted during its copy leaves the source alone", async () => {
    const base = fakeAdapter();
    const started = Promise.withResolvers<undefined>();
    const finish = Promise.withResolvers<undefined>();
    const copied = Promise.withResolvers<undefined>();
    const del = mock(base.delete);

    // Like an adapter whose client takes no signal: the copy runs on.
    const adapter = {
      ...base,
      copy: async (from: string, to: string) => {
        started.resolve();
        await finish.promise;
        await base.copy(from, to);
        copied.resolve();
      },
      delete: del,
    };

    const files = new Files({ adapter });
    const controller = new AbortController();
    await files.upload("from.txt", "old");

    const moving = files.move("from.txt", "to.txt", {
      signal: controller.signal,
    });

    await started.promise;
    controller.abort();
    await expect(moving).rejects.toMatchObject({ aborted: true });

    // The caller was told the move failed, so the key is theirs to write.
    await files.upload("from.txt", "new");
    finish.resolve();
    await copied.promise;
    await Bun.sleep(1);

    expect(del).not.toHaveBeenCalled();
    const got = await files.download("from.txt");
    expect(await got.text()).toBe("new");
  });

  test("move is a no-op when source and destination are the same key", async () => {
    const adapter = fakeAdapter();
    // A naive copy+delete would copy the object onto itself, then delete it —
    // destroying it. The same-key guard must prevent that.
    const copy = mock(adapter.copy);
    const del = mock(adapter.delete);
    const files = new Files({ adapter: { ...adapter, copy, delete: del } });
    await files.upload("same.txt", "keep");

    await files.move("same.txt", "same.txt");

    expect(copy).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
    const got = await files.download("same.txt");
    expect(await got.text()).toBe("keep");
  });

  test("move prefers the adapter's native move when present", async () => {
    const base = fakeAdapter();
    const native = mock((from: string, to: string) => base.copy(from, to));
    const copy = mock(base.copy);
    const del = mock(base.delete);
    const adapter = { ...base, copy, delete: del, move: native };
    const files = new Files({ adapter });
    await files.upload("from.txt", "payload");

    await files.move("from.txt", "to.txt");

    expect(native).toHaveBeenCalledWith("from.txt", "to.txt", undefined);
    // Native move owns the relocation — the copy+delete fallback must not run.
    expect(copy).not.toHaveBeenCalled();
    expect(del).not.toHaveBeenCalled();
  });

  test("file handle supports move helpers", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const source = files.file("source.txt");
    await source.upload("payload");

    await source.moveTo("moved.txt");
    expect(await source.exists()).toBe(false);
    const moved = await files.download("moved.txt");
    expect(await moved.text()).toBe("payload");

    const target = files.file("final.txt");
    await target.moveFrom("moved.txt");
    expect(await files.exists("moved.txt")).toBe(false);
    const final = await target.download();
    expect(await final.text()).toBe("payload");
  });

  test("listAll iterates every object across pages", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await Promise.all(
      [0, 1, 2, 3, 4].map((i) => files.upload(`f${i}.txt`, String(i)))
    );

    const keys: string[] = [];

    // A page size below the total forces listAll to follow the cursor.
    for await (const file of files.listAll({ limit: 2 })) {
      keys.push(file.key);
    }

    expect(keys.toSorted()).toEqual([
      "f0.txt",
      "f1.txt",
      "f2.txt",
      "f3.txt",
      "f4.txt",
    ]);
  });

  test("listAll honors prefix and the constructor prefix strips keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });
    await files.upload("avatars/1.png", "one");
    await files.upload("avatars/2.png", "two");
    await files.upload("docs/1.txt", "doc");

    const keys: string[] = [];

    for await (const file of files.listAll({ limit: 1, prefix: "avatars/" })) {
      keys.push(file.key);
    }

    expect(keys.toSorted()).toEqual(["avatars/1.png", "avatars/2.png"]);
  });

  test("list returns items filtered by prefix", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("a/1.txt", "1");
    await files.upload("a/2.txt", "2");
    await files.upload("b/3.txt", "3");
    const { items } = await files.list({ prefix: "a/" });
    expect(items.map((i) => i.key).toSorted()).toEqual(["a/1.txt", "a/2.txt"]);
  });

  test("list with a delimiter returns folders as common prefixes", async () => {
    const files = new Files({
      adapter: fakeAdapter({ supportsDelimiter: true }),
    });

    await files.upload("a/1.txt", "1");
    await files.upload("a/b/2.txt", "2");
    await files.upload("a/c/3.txt", "3");

    const { items, prefixes } = await files.list({
      delimiter: "/",
      prefix: "a/",
    });

    expect(items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(prefixes).toEqual(["a/b/", "a/c/"]);
  });

  test("a constructor prefix strips both item keys and common prefixes", async () => {
    const files = new Files({
      adapter: fakeAdapter({ supportsDelimiter: true }),
      prefix: "users",
    });

    await files.upload("avatars/1.png", "one");
    await files.upload("avatars/thumbs/2.png", "two");

    const { items, prefixes } = await files.list({
      delimiter: "/",
      prefix: "avatars/",
    });

    expect(items.map((i) => i.key)).toEqual(["avatars/1.png"]);
    expect(prefixes).toEqual(["avatars/thumbs/"]);
  });

  test("list rejects a delimiter on an adapter without support", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("a/1.txt", "1");
    await expect(files.list({ delimiter: "/" })).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  test("list rejects an empty delimiter", async () => {
    const files = new Files({
      adapter: fakeAdapter({ supportsDelimiter: true }),
    });

    await expect(files.list({ delimiter: "" })).rejects.toMatchObject({
      code: "Invalid",
    });
  });

  test("listAll ignores delimiter and walks the whole tree", async () => {
    const files = new Files({
      adapter: fakeAdapter({ supportsDelimiter: true }),
    });

    await files.upload("a/1.txt", "1");
    await files.upload("a/b/2.txt", "2");
    await files.upload("a/c/3.txt", "3");
    const keys: string[] = [];

    for await (const file of files.listAll({ delimiter: "/", prefix: "a/" })) {
      keys.push(file.key);
    }

    expect(keys.toSorted()).toEqual(["a/1.txt", "a/b/2.txt", "a/c/3.txt"]);
  });

  test("constructor retries Provider failures", async () => {
    const adapter = fakeAdapter();
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...adapter,
        head(key: string, opts?: OperationOptions) {
          attempts += 1;

          if (attempts < 3) {
            throw new TypeError("temporary");
          }

          return adapter.head(key, opts);
        },
      },
      retries: 2,
    });

    await files.upload("retry.txt", "ok");
    const info = await files.head("retry.txt");

    expect(info.key).toBe("retry.txt");
    expect(attempts).toBe(3);
  });

  test("retry backoff receives attempt and wrapped error", async () => {
    const adapter = fakeAdapter();
    const backoffCalls: { attempt: number; message: string }[] = [];
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...adapter,
        exists(key: string, opts?: OperationOptions) {
          attempts += 1;

          if (attempts === 1) {
            throw new Error("network");
          }

          return adapter.exists(key, opts);
        },
      },
      retries: {
        backoff: ({ attempt, error }) => {
          backoffCalls.push({ attempt, message: error.message });

          return 0;
        },
        max: 1,
      },
    });

    await files.upload("exists.txt", "ok");

    expect(await files.exists("exists.txt")).toBe(true);
    expect(backoffCalls).toEqual([{ attempt: 1, message: "network" }]);
  });

  test("per-call retries override constructor retries", async () => {
    const adapter = fakeAdapter();
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...adapter,
        head(key: string, opts?: OperationOptions) {
          attempts += 1;

          if (attempts === 1) {
            throw new Error("temporary");
          }

          return adapter.head(key, opts);
        },
      },
      retries: 0,
    });

    await files.upload("override.txt", "ok");
    await files.head("override.txt", { retries: { backoff: () => 0, max: 1 } });

    expect(attempts).toBe(2);
  });

  test("NotFound errors are not retried", async () => {
    const adapter = fakeAdapter();
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...adapter,
        head() {
          attempts += 1;
          throw new FilesError("NotFound", "missing");
        },
      },
      retries: { backoff: () => 0, max: 3 },
    });

    try {
      await files.head("missing.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
      expect(attempts).toBe(1);
    }
  });

  test("Unauthorized and Conflict errors are not retried", async () => {
    for (const code of ["Unauthorized", "Conflict"] as const) {
      let attempts = 0;

      const files = new Files({
        adapter: {
          ...fakeAdapter(),
          head() {
            attempts += 1;
            throw new FilesError(code, code);
          },
        },
        retries: { backoff: () => 0, max: 3 },
      });

      try {
        // eslint-disable-next-line no-await-in-loop -- per-code retry assertion runs against a fresh per-iteration Files/counter
        await files.head(`${code}.txt`);
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe(code);
        expect(attempts).toBe(1);
      }
    }
  });

  test("retries stop at the configured max", async () => {
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        exists() {
          attempts += 1;
          throw new Error("still broken");
        },
      },
      retries: { backoff: () => 0, max: 2 },
    });

    try {
      await files.exists("cap.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toBe("still broken");
      expect(attempts).toBe(3);
    }
  });

  test("ReadableStream uploads are not retried", async () => {
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        upload() {
          attempts += 1;
          throw new Error("stream upload failed");
        },
      },
      retries: { backoff: () => 0, max: 3 },
    });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("payload"));
        controller.close();
      },
    });

    try {
      await files.upload("stream.txt", stream);
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toBe("stream upload failed");
      expect(attempts).toBe(1);
    }
  });

  test("timeout aborts an operation, passes signal to the adapter, and is not retried", async () => {
    let attempts = 0;
    let seenSignal: AbortSignal | undefined;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head(_key: string, opts?: OperationOptions): Promise<never> {
          attempts += 1;
          seenSignal = opts?.signal;

          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(opts.signal?.reason);
            });
          });
        },
      },
      retries: 3,
      timeout: 1,
    });

    try {
      await files.head("slow.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe(
        "Operation timed out after 1ms"
      );
      expect(attempts).toBe(1);
      expect(seenSignal).toBeDefined();
      expect(seenSignal?.aborted).toBe(true);
    }
  });

  test("aborted caller signal fails before the adapter is called", async () => {
    let attempts = 0;
    const controller = new AbortController();
    controller.abort(new Error("stop"));

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        exists() {
          attempts += 1;

          return Promise.resolve(true);
        },
      },
      retries: 3,
    });

    try {
      await files.exists("x.txt", { signal: controller.signal });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toBe("Operation aborted: stop");
      expect(attempts).toBe(0);
    }
  });

  test("constructor signal aborts a pending operation", async () => {
    const controller = new AbortController();

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head(_key: string, opts?: OperationOptions): Promise<never> {
          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(new Error("adapter saw abort"));
            });
          });
        },
      },
      signal: controller.signal,
    });

    const pending = files.head("constructor-abort.txt");
    controller.abort(new Error("constructor stop"));

    try {
      await pending;
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toBe(
        "Operation aborted: constructor stop"
      );
    }
  });

  test("bulk reads honor the constructor signal", async () => {
    const controller = new AbortController();

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head(_key: string, opts?: OperationOptions): Promise<never> {
          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(new Error("adapter saw abort"));
            });
          });
        },
      },
      signal: controller.signal,
    });

    const pending = files.head(["a.txt", "b.txt"]);
    controller.abort(new Error("bulk stop"));

    const result = await pending;
    expect(result.results).toHaveLength(0);
    expect(result.errors).toHaveLength(2);

    for (const entry of result.errors ?? []) {
      expect(entry.error.aborted).toBe(true);
    }
  });

  test("bulk deletes honor the constructor timeout", async () => {
    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        delete(_key: string, opts?: OperationOptions): Promise<never> {
          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(opts.signal?.reason);
            });
          });
        },
        // Force the per-key fan-out path past the hanging delete().
        deleteMany: undefined,
      },
      timeout: 20,
    });

    const result = await files.delete(["slow-1", "slow-2"]);
    expect(result.results).toHaveLength(0);
    expect(result.errors).toHaveLength(2);

    for (const entry of result.errors ?? []) {
      expect(entry.error.timedOut).toBe(true);
    }
  });

  test("a native bulk delete stops at the first 1000-key slice that outlives the constructor timeout", async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    const slices: string[][] = [];

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[]) {
          slices.push(sliceKeys);

          // The second slice hangs past the timeout; the first settles.
          return slices.length === 2
            ? // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
              new Promise<never>(() => {})
            : Promise.resolve({ results: sliceKeys });
        },
      },
      timeout: 20,
    });

    const result = await files.delete(keys);
    // The hung slice may still be deleting, so no third slice overlaps it.
    expect(slices.map((slice) => slice.length)).toEqual([1000, 1000]);
    expect(result.results).toEqual(keys.slice(0, 1000));
    expect(result.errors?.map((entry) => entry.key)).toEqual(keys.slice(1000));

    for (const entry of result.errors ?? []) {
      expect(entry.error.timedOut).toBe(true);
    }
  });

  test("a native bulk delete sends no further slice once the constructor signal aborts", async () => {
    const controller = new AbortController();
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    let calls = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[]) {
          calls += 1;

          if (calls === 2) {
            controller.abort(new Error("stop"));

            // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
            return new Promise<never>(() => {});
          }

          return Promise.resolve({ results: sliceKeys });
        },
      },
      signal: controller.signal,
    });

    const result = await files.delete(keys);
    expect(calls).toBe(2);
    expect(result.results).toEqual(keys.slice(0, 1000));
    expect(result.errors?.map((entry) => entry.key)).toEqual(keys.slice(1000));

    for (const entry of result.errors ?? []) {
      expect(entry.error.aborted).toBe(true);
    }
  });

  test("a native bulk delete keeps per-key errors from each slice and still rejects on a hard failure", async () => {
    const base = fakeAdapter();
    const files = new Files({ adapter: base, timeout: 1000 });
    const result = await files.delete(["a.txt", "fail/x", "b.txt"]);
    expect(result.results).toEqual(["a.txt", "b.txt"]);
    expect(result.errors?.map((entry) => entry.key)).toEqual(["fail/x"]);

    const offline = new Files({
      adapter: {
        ...base,
        deleteMany: () => Promise.reject(new Error("bucket offline")),
      },
      timeout: 1000,
    });

    await expect(offline.delete(["a.txt"])).rejects.toMatchObject({
      message: "bucket offline",
    });
  });

  test("a native bulk delete reports a later slice that fails outright and sends the next one", async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    let calls = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[]) {
          calls += 1;

          return calls === 2
            ? Promise.reject(new Error("bucket offline"))
            : Promise.resolve({ results: sliceKeys });
        },
      },
      timeout: 1000,
    });

    const result = await files.delete(keys);
    // The failed call has settled, so nothing overlaps the third slice.
    expect(calls).toBe(3);
    expect(result.results).toEqual([
      ...keys.slice(0, 1000),
      ...keys.slice(2000),
    ]);
    expect(result.errors?.map((entry) => entry.key)).toEqual(
      keys.slice(1000, 2000)
    );

    for (const entry of result.errors ?? []) {
      expect(entry.error).toBeInstanceOf(FilesError);
      expect(entry.error.message).toBe("bucket offline");
    }
  });

  test("a native bulk delete whose first slice times out reports every key instead of rejecting", async () => {
    const keys = Array.from({ length: 1500 }, (_, i) => `k${i}`);
    let calls = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany() {
          calls += 1;

          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise<never>(() => {});
        },
      },
      timeout: 20,
    });

    const result = await files.delete(keys);
    expect(calls).toBe(1);
    expect(result.results).toEqual([]);
    expect(result.errors?.map((entry) => entry.key)).toEqual(keys);

    for (const entry of result.errors ?? []) {
      expect(entry.error.timedOut).toBe(true);
    }
  });

  test("a native bulk delete under an already-aborted constructor signal reaches no adapter", async () => {
    const controller = new AbortController();
    controller.abort(new Error("stop"));
    let calls = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[]) {
          calls += 1;

          return Promise.resolve({ results: sliceKeys });
        },
      },
      signal: controller.signal,
    });

    const result = await files.delete(["a.txt", "b.txt"]);
    expect(calls).toBe(0);
    expect(result.results).toEqual([]);
    expect(result.errors?.map((entry) => entry.key)).toEqual([
      "a.txt",
      "b.txt",
    ]);

    for (const entry of result.errors ?? []) {
      expect(entry.error.aborted).toBe(true);
    }
  });

  test("a native bulk delete hands each slice the signal its timeout aborts", async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    const calls: (AdapterDeleteManyOptions | undefined)[] = [];

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[], opts?: AdapterDeleteManyOptions) {
          calls.push(opts);

          // The second slice hangs past the timeout; the first settles.
          return calls.length === 2
            ? // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
              new Promise<never>(() => {})
            : Promise.resolve({ results: sliceKeys });
        },
      },
      timeout: 20,
    });

    const result = await files.delete(keys, { concurrency: 2 });
    expect(result.errors?.map((entry) => entry.key)).toEqual(keys.slice(1000));
    expect(calls).toHaveLength(2);
    // The caller's options still reach the adapter alongside the signal.
    expect(calls.map((opts) => opts?.concurrency)).toEqual([2, 2]);
    const [first, second] = calls.map((opts) => opts?.signal);
    // Each slice gets its own attempt's signal: the first settled before its
    // timeout, and the hung one was told to stop.
    expect(first).toBeInstanceOf(AbortSignal);
    expect(first).not.toBe(second);
    expect(first?.aborted).toBe(false);
    expect(second?.aborted).toBe(true);
  });

  test("a native bulk delete never hands the adapter a signal from the caller's options", async () => {
    const foreign = new AbortController();
    // A wider-typed variable skips the excess-property check, so a signal can
    // reach the bulk form even though it takes none.
    const widened = { concurrency: 4, signal: foreign.signal };
    const opts: DeleteManyOptions = widened;
    const seen: (AdapterDeleteManyOptions | undefined)[] = [];

    const adapter = {
      ...fakeAdapter(),
      deleteMany(sliceKeys: string[], adapterOpts?: AdapterDeleteManyOptions) {
        seen.push(adapterOpts);

        return Promise.resolve({ results: sliceKeys });
      },
    };

    await new Files({ adapter }).delete(["a.txt"], opts);
    await new Files({ adapter, timeout: 1000 }).delete(["a.txt"], opts);
    expect(seen.map((adapterOpts) => adapterOpts?.concurrency)).toEqual([4, 4]);
    // Unbounded: no signal at all. Bounded: the slice's own, not the caller's.
    expect(seen[0]?.signal).toBeUndefined();
    expect(seen[1]?.signal).toBeInstanceOf(AbortSignal);
    expect(seen[1]?.signal).not.toBe(foreign.signal);
  });

  test("a native bulk delete with no constructor signal or timeout is one adapter call", async () => {
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    const calls: number[] = [];

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        deleteMany(sliceKeys: string[]) {
          calls.push(sliceKeys.length);

          return Promise.resolve({ results: sliceKeys });
        },
      },
    });

    const result = await files.delete(keys);
    expect(calls).toEqual([2500]);
    expect(result).toEqual({ results: keys });
  });

  test("per-call signal aborts a pending operation even with a constructor signal", async () => {
    const constructorController = new AbortController();
    const callController = new AbortController();
    let seenSignal: AbortSignal | undefined;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head(_key: string, opts?: OperationOptions): Promise<never> {
          seenSignal = opts?.signal;

          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(new Error("adapter saw abort"));
            });
          });
        },
      },
      signal: constructorController.signal,
    });

    const pending = files.head("call-abort.txt", {
      signal: callController.signal,
    });

    callController.abort(new Error("call stop"));

    try {
      await pending;
      throw new Error("should have thrown");
    } catch (error) {
      expect(seenSignal).toBeDefined();
      expect(seenSignal).not.toBe(constructorController.signal);
      expect(seenSignal).not.toBe(callController.signal);
      expect((error as FilesError).message).toBe(
        "Operation aborted: call stop"
      );
    }
  });

  test("per-call timeout overrides the constructor timeout", async () => {
    let attempts = 0;

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head(_key: string, opts?: OperationOptions): Promise<never> {
          attempts += 1;

          // oxlint-disable-next-line promise/avoid-new -- test needs a pending adapter call.
          return new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => {
              reject(opts.signal?.reason);
            });
          });
        },
      },
      retries: 2,
      timeout: 50,
    });

    try {
      await files.head("override-timeout.txt", { timeout: 1 });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toBe(
        "Operation timed out after 1ms"
      );
      expect(attempts).toBe(1);
    }
  });

  test("file handles forward per-call operation options", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    const adapter = fakeAdapter();

    const files = new Files({
      adapter: {
        ...adapter,
        delete(key: string, opts?: OperationOptions) {
          seenSignal = opts?.signal;

          return adapter.delete(key, opts);
        },
      },
    });

    await files.upload("handle-options.txt", "ok");
    await files
      .file("handle-options.txt")
      .delete({ signal: controller.signal });

    expect(seenSignal).toBe(controller.signal);
  });

  test("constructor prefix round-trips upload, head, download, and exists keys", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });

    const uploaded = await files.upload("123", "avatar");
    expect(uploaded.key).toBe("123");
    expect(adapter.has("users/123")).toBe(true);

    const head = await files.head(uploaded.key);
    expect(head.key).toBe("123");
    expect(await files.exists(uploaded.key)).toBe(true);

    const downloaded = await files.download(uploaded.key);
    expect(downloaded.key).toBe("123");
    // `name` aliases the key and must be stripped alongside it.
    expect(downloaded.name).toBe("123");
    expect(downloaded.name).toBe("123");
    expect(await downloaded.text()).toBe("avatar");
  });

  test("constructor prefix normalizes leading and trailing slashes on prefix and key", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "/users/" });

    const uploaded = await files.upload("/123", "avatar");
    expect(uploaded.key).toBe("123");
    expect(adapter.has("users/123")).toBe(true);
  });

  test("constructor prefix keeps file handle keys consistent", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });
    const avatar = files.file("123");

    expect(avatar.key).toBe("123");
    await avatar.upload("avatar");
    const head = await avatar.head();
    const downloaded = await avatar.download();
    expect(head.key).toBe("123");
    expect(downloaded.key).toBe("123");
  });

  test("constructor prefix lets listed keys round-trip into delete", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });

    await files.upload("123", "one");
    await files.upload("456", "two");

    const { items } = await files.list();
    expect(items.map((item) => item.key).toSorted()).toEqual(["123", "456"]);

    const [firstItem] = items;

    if (!firstItem) {
      throw new Error("expected a listed item");
    }

    await files.delete(firstItem.key);
    expect(adapter.has("users/123")).toBe(false);
  });

  test("constructor prefix scopes list queries and strips listed item keys", async () => {
    const base = fakeAdapter();
    let seenPrefix: string | undefined;

    const adapter = {
      ...base,
      list(opts?: ListOptions) {
        seenPrefix = opts?.prefix;

        return base.list(opts);
      },
    };

    const files = new Files({ adapter, prefix: "users" });

    await files.upload("avatars/1.png", "one");
    await files.upload("avatars/2.png", "two");
    await files.upload("docs/1.txt", "doc");

    const first = await files.list({ limit: 1, prefix: "avatars" });
    expect(seenPrefix).toBe("users/avatars");
    expect(first.items.map((item) => item.key)).toEqual(["avatars/1.png"]);

    const second = await files.list({
      cursor: first.cursor,
      limit: 1,
      prefix: "avatars",
    });

    expect(second.items.map((item) => item.key)).toEqual(["avatars/2.png"]);
  });

  test("constructor prefix list without explicit prefix does not match sibling paths", async () => {
    const adapter = fakeAdapter();
    await adapter.upload("users/123", "user");
    await adapter.upload("users-archive/123", "archive");
    const files = new Files({ adapter, prefix: "users" });

    const { items } = await files.list();
    expect(items.map((item) => item.key)).toEqual(["123"]);
  });

  test("constructor prefix applies to urls, signed uploads, copy, and handle helpers", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });
    const avatar = files.file("123");

    await avatar.upload("avatar");
    const url = await avatar.url({ expiresIn: 60 });
    expect(url).toContain(encodeURIComponent("users/123"));

    await avatar.copyTo("456");
    const copied = await files.download("456");
    expect(await copied.text()).toBe("avatar");

    const mirror = files.file("789");
    await mirror.copyFrom("456");
    const mirrored = await mirror.download();
    expect(await mirrored.text()).toBe("avatar");

    await files.move("456", "654");
    expect(adapter.has("users/456")).toBe(false);
    expect(adapter.has("users/654")).toBe(true);

    const signed = await files.signedUploadUrl("999", { expiresIn: 60 });
    expect(signed.url).toContain(encodeURIComponent("users/999"));

    await avatar.delete();
    expect(adapter.has("users/123")).toBe(false);
  });

  test("constructor prefix validation rejects non-string and null bytes", () => {
    expect(
      () => new Files({ adapter: fakeAdapter(), prefix: 123 as never })
    ).toThrow(/prefix must be a string/u);
    expect(
      () => new Files({ adapter: fakeAdapter(), prefix: "users\0bad" })
    ).toThrow(/prefix must not contain null bytes/u);
  });

  test.each(["", "/", "///"])(
    "constructor prefix %p means no prefix",
    async (prefix) => {
      const adapter = fakeAdapter();
      const files = new Files({ adapter, prefix });
      expect(files.prefix).toBe("");
      await files.upload("a.txt", "x");
      expect(adapter.has("a.txt")).toBe(true);
      expect(files.readonly().prefix).toBe("");
    }
  );

  test("constructor prefix only strips exact path prefixes from adapter keys", async () => {
    const base = fakeAdapter();
    await base.upload("users/123", "avatar");

    const files = new Files({
      adapter: {
        ...base,
        async head(key) {
          const file = await base.head(key);

          return { ...file, key: "users-archive/123" };
        },
      },
      prefix: "users",
    });

    const head = await files.head("123");
    expect(head.key).toBe("users-archive/123");
  });

  test("error normalization wraps adapter errors as FilesError with code", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    try {
      await files.download("missing");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("non-FilesError thrown by adapter is wrapped as Provider", async () => {
    const adapter = fakeAdapter();

    const broken = {
      ...adapter,
      upload() {
        throw new TypeError("kaboom");
      },
    };

    const files = new Files({ adapter: broken });

    try {
      await files.upload("x", "y");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("kaboom");
    }
  });

  test("raw exposes the adapter's native client", () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    expect(files.raw).toBe(adapter.raw);
  });

  test("adapter getter returns the underlying adapter", () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter });
    expect(files.adapter).toBe(adapter);
  });

  test("capabilities derives flags from the adapter, defaulting conservatively", () => {
    // The fake advertises metadata + cacheControl and nothing else: no range,
    // no progress, no resumable/multipart, no declared signedUrl / copy flags.
    const files = new Files({ adapter: fakeAdapter() });
    expect(files.capabilities).toEqual({
      cacheControl: true,
      conditional: {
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
      },
      delimiter: false,
      events: false,
      metadata: true,
      publicUrl: false,
      rangeRead: false,
      resumable: false,
      serverSideCopy: false,
      signedUpload: { contentType: false, maxSize: false, supported: false },
      signedUrl: {
        contentType: false,
        disposition: true,
        expiry: "exact",
        supported: true,
      },
      uploadProgress: false,
    });
  });

  test("capabilities reflects range + delimiter when the adapter advertises them", () => {
    const files = new Files({
      adapter: fakeAdapter({ supportsDelimiter: true, supportsRange: true }),
    });

    expect(files.capabilities.rangeRead).toBe(true);
    expect(files.capabilities.delimiter).toBe("any");
  });

  test("capabilities surfaces resumable, progress, copy, and signing declarations", () => {
    const base = fakeAdapter();

    const adapter: Adapter = {
      ...base,
      capabilities: {
        ...base.capabilities,
        serverSideCopy: true,
        signedUpload: { maxSize: true, supported: true },
        signedUrl: { maxExpiresIn: 604_800, supported: true },
        uploadProgress: true,
      },
      resumableUpload: () => {
        throw new Error("unused");
      },
    };

    const files = new Files({ adapter });
    expect(files.capabilities).toEqual({
      cacheControl: true,
      conditional: {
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
      },
      delimiter: false,
      events: false,
      metadata: true,
      publicUrl: false,
      rangeRead: false,
      resumable: true,
      serverSideCopy: true,
      signedUpload: { contentType: false, maxSize: true, supported: true },
      signedUrl: {
        contentType: false,
        disposition: false,
        expiry: "exact",
        maxExpiresIn: 604_800,
        supported: true,
      },
      uploadProgress: true,
    });
  });

  test("url returns a string with the configured expiry", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("k.txt", "v");
    const url = await files.url("k.txt", { expiresIn: 60 });
    expect(url).toMatch(/^https:\/\/fake\.local/u);
    expect(url).toContain("expires=60");
  });

  test("signedUploadUrl returns a discriminated SignedUpload", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const out = await files.signedUploadUrl("k.txt", { expiresIn: 60 });
    expect(out.method).toBe("PUT");
    expect(out.url).toMatch(/^https:\/\/fake\.local/u);
  });

  test("empty key is rejected at the SDK boundary", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    try {
      await files.upload("", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toMatch(/non-empty/u);
    }
  });

  test("null bytes in keys are rejected at the SDK boundary", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    try {
      await files.download("foo\0bar");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toMatch(/null bytes/u);
    }
  });

  test("copy validates both source and destination keys", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    try {
      await files.copy("a.txt", "");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toMatch(/copy destination/u);
    }
  });

  test("exists validates the key at the SDK boundary", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    try {
      await files.exists("");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).message).toMatch(/non-empty/u);
    }
  });
});

describe("upload progress", () => {
  test("buffered body brackets the upload with a 0 and a final event", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const events: UploadProgress[] = [];

    await files.upload("a.txt", "hello", {
      onProgress: (p) => events.push(p),
    });

    expect(events).toEqual([
      { loaded: 0, total: 5 },
      { loaded: 5, total: 5 },
    ]);
  });

  test("stream body reports byte-level progress as it's consumed", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const events: UploadProgress[] = [];

    await files.upload(
      "s.bin",
      streamOf([
        new Uint8Array([1, 2, 3]),
        new Uint8Array([4, 5]),
        new Uint8Array([6]),
      ]),
      { onProgress: (p) => events.push(p) }
    );

    // Cumulative loaded after each chunk; total is unknown for a stream.
    expect(events.map((e) => e.loaded)).toEqual([3, 5, 6]);
    expect(events.every((e) => e.total === undefined)).toBe(true);
  });

  test("the wrapped stream still uploads the original bytes", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("s.bin", streamOf([new Uint8Array([1, 2, 3, 4])]), {
      onProgress: () => {
        // no-op
      },
    });
    const got = await files.download("s.bin");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4])
    );
  });

  test("no progress events fire without an onProgress callback", async () => {
    // A throwing reporter would surface if the wrapper called it unbidden.
    const adapter: Adapter = {
      ...fakeAdapter(),
    };

    const files = new Files({ adapter });
    const result = await files.upload("a.txt", "hello");
    expect(result.size).toBe(5);
  });

  test("defers entirely to a self-reporting adapter", async () => {
    const base = fakeAdapter();

    const adapter: Adapter = {
      ...base,
      capabilities: { ...base.capabilities, uploadProgress: true },
      upload(key, body, opts) {
        opts?.onProgress?.({ loaded: 10, total: 20 });
        opts?.onProgress?.({ loaded: 20, total: 20 });

        return base.upload(key, body, opts);
      },
    };

    const files = new Files({ adapter });
    const events: UploadProgress[] = [];

    await files.upload("x.bin", "hello", {
      onProgress: (p) => events.push(p),
    });

    // No 0/total bracketing from the wrapper — the adapter owns the reports.
    expect(events).toEqual([
      { loaded: 10, total: 20 },
      { loaded: 20, total: 20 },
    ]);
  });

  test("buffered ArrayBuffer / Uint8Array / Blob bodies surface their byte length as total", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const seen: Record<string, UploadProgress[]> = { ab: [], blob: [], u8: [] };

    await files.upload("ab", new ArrayBuffer(4), {
      onProgress: (p) => seen.ab?.push(p),
    });
    await files.upload("u8", new Uint8Array([1, 2, 3]), {
      onProgress: (p) => seen.u8?.push(p),
    });
    await files.upload("blob", new Blob(["hello"]), {
      onProgress: (p) => seen.blob?.push(p),
    });

    expect(seen.ab).toEqual([
      { loaded: 0, total: 4 },
      { loaded: 4, total: 4 },
    ]);
    expect(seen.u8).toEqual([
      { loaded: 0, total: 3 },
      { loaded: 3, total: 3 },
    ]);
    expect(seen.blob).toEqual([
      { loaded: 0, total: 5 },
      { loaded: 5, total: 5 },
    ]);
  });

  test("a throwing onProgress neither fails the upload nor retries it", async () => {
    const base = fakeAdapter();
    let uploads = 0;

    const adapter: Adapter = {
      ...base,
      upload(key, body, opts) {
        uploads += 1;

        return base.upload(key, body, opts);
      },
    };

    const files = new Files({ adapter });

    // With retries configured, a post-upload `onProgress` throw treated as a
    // provider error would re-run the attempt — re-uploading the body — and
    // ultimately reject. It must do neither: progress is fire-and-forget.
    const result = await files.upload("a.txt", "hello", {
      onProgress: () => {
        throw new Error("reporter boom");
      },
      retries: 3,
    });

    expect(result.size).toBe(5);
    expect(uploads).toBe(1);
    expect(base.has("a.txt")).toBe(true);
  });

  test("a throwing onProgress can't fail or retry a self-reporting adapter's upload", async () => {
    const base = fakeAdapter();
    let uploads = 0;

    const adapter: Adapter = {
      ...base,
      capabilities: { ...base.capabilities, uploadProgress: true },
      upload(key, body, opts) {
        uploads += 1;
        // The adapter reports from inside its own upload, so an unguarded
        // throw here would reject the attempt and `retries` would re-send it.
        opts?.onProgress?.({ loaded: 5, total: 5 });

        return base.upload(key, body, opts);
      },
    };

    const files = new Files({ adapter });
    let reports = 0;

    const result = await files.upload("a.txt", "hello", {
      onProgress: () => {
        reports += 1;
        throw new Error("reporter boom");
      },
      retries: 3,
    });

    expect(result.size).toBe(5);
    expect(uploads).toBe(1);
    expect(reports).toBe(1);
  });

  test("a throwing onProgress does not error a streaming upload", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    await files.upload("s.bin", streamOf([new Uint8Array([1, 2, 3, 4])]), {
      onProgress: () => {
        throw new Error("reporter boom");
      },
    });

    const got = await files.download("s.bin");
    expect(new Uint8Array(await got.arrayBuffer())).toEqual(
      new Uint8Array([1, 2, 3, 4])
    );
  });

  test("countingStream cancel propagates to the source reader", async () => {
    let cancelledWith: unknown;

    const source = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancelledWith = reason;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    });

    const counted = countingStream(source, () => {
      // ignore progress
    });

    const reader = counted.getReader();
    await reader.read();
    await reader.cancel("stop");
    expect(cancelledWith).toBe("stop");
  });

  test("bulk upload tags each item's progress with its key", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    const events: (UploadProgress & { key: string })[] = [];

    await files.upload(
      [
        { body: "aa", key: "a.txt" },
        { body: "bbbb", key: "b.txt" },
      ],
      { onProgress: (p) => events.push(p) }
    );

    expect(events.filter((e) => e.key === "a.txt")).toEqual([
      { key: "a.txt", loaded: 0, total: 2 },
      { key: "a.txt", loaded: 2, total: 2 },
    ]);
    expect(events.filter((e) => e.key === "b.txt")).toEqual([
      { key: "b.txt", loaded: 0, total: 4 },
      { key: "b.txt", loaded: 4, total: 4 },
    ]);
  });
});

const searchCollect = async (
  gen: AsyncGenerator<{ key: string }, void>
): Promise<string[]> => {
  const keys: string[] = [];

  for await (const file of gen) {
    keys.push(file.key);
  }

  return keys;
};

const searchSeed = async (files: Files, keys: string[]): Promise<void> => {
  await Promise.all(keys.map((key) => files.upload(key, key)));
};

// A fakeAdapter whose `list` records the prefix it's called with, so tests can
// assert prefix push-down (or its absence).
const listSpy = (): {
  adapter: ReturnType<typeof fakeAdapter>;
  prefixes: (string | undefined)[];
} => {
  const adapter = fakeAdapter();
  const prefixes: (string | undefined)[] = [];
  const baseList = adapter.list.bind(adapter);
  adapter.list = (opts) => {
    prefixes.push(opts?.prefix);

    return baseList(opts);
  };

  return { adapter, prefixes };
};

describe("Files.search", () => {
  test("glob is the default and matches whole keys within a segment", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a/1.txt", "a/2.log", "a/deep/3.txt", "b/4.txt"]);
    // `*` does not cross `/`, so the nested a/deep/3.txt is excluded.
    expect(await searchCollect(files.search("a/*.txt"))).toEqual(["a/1.txt"]);
  });

  test("`**` spans path segments at any depth", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["docs/x.pdf", "docs/2024/q1.pdf", "img/y.png"]);
    const keys = await searchCollect(files.search("docs/**/*.pdf"));
    expect(keys.toSorted()).toEqual(["docs/2024/q1.pdf", "docs/x.pdf"]);
  });

  test("`**` finds a key that holds a line break", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["docs/a.txt", "docs/line\nbreak.txt"]);
    const keys = await searchCollect(files.search("**"));
    expect(keys.toSorted()).toEqual(["docs/a.txt", "docs/line\nbreak.txt"]);
  });

  test("walks across pages when the page size is below the match count", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, [
      "p/1.txt",
      "p/2.txt",
      "p/3.txt",
      "p/4.txt",
      "q/5.txt",
    ]);
    const keys = await searchCollect(files.search("p/*.txt", { limit: 2 }));
    expect(keys.toSorted()).toEqual([
      "p/1.txt",
      "p/2.txt",
      "p/3.txt",
      "p/4.txt",
    ]);
  });

  test("pushes a glob's literal prefix down to the underlying list", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, [
      "uploads/2024/a.pdf",
      "uploads/2023/b.pdf",
      "other/c.pdf",
    ]);

    expect(await searchCollect(files.search("uploads/2024/*.pdf"))).toEqual([
      "uploads/2024/a.pdf",
    ]);
    expect(prefixes).toEqual(["uploads/2024"]);
  });

  test("finds keys under a literal brace segment", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["users/{id}/a.json", "users/{id}/b.txt"]);

    // The scanned glob base used to be the whole pattern here, so the walk
    // listed a prefix no key starts with and the search came back empty.
    expect(await searchCollect(files.search("users/{id}/*.json"))).toEqual([
      "users/{id}/a.json",
    ]);
    expect(await searchCollect(files.search("users/\\{id\\}/*.json"))).toEqual([
      "users/{id}/a.json",
    ]);
  });

  test("a leading-wildcard glob pushes down no prefix", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, ["a/x.txt", "b/y.txt"]);

    const keys = await searchCollect(files.search("**/*.txt"));
    expect(keys.toSorted()).toEqual(["a/x.txt", "b/y.txt"]);
    expect(prefixes).toEqual([undefined]);
  });

  test("match: regex tests the key, and an explicit prefix bounds the walk", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, [
      "logs/error.log",
      "logs/info.log",
      "data/error.log",
    ]);

    expect(
      await searchCollect(
        files.search("error\\.log$", { match: "regex", prefix: "logs/" })
      )
    ).toEqual(["logs/error.log"]);
    expect(prefixes).toEqual(["logs/"]);
  });

  test("a RegExp instance matches by regex", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a.txt", "b.png", "c.txt"]);
    const keys = await searchCollect(files.search(/\.txt$/u));
    expect(keys.toSorted()).toEqual(["a.txt", "c.txt"]);
  });

  test("stateful RegExp instances match every key independently", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a.txt", "b.txt", "c.txt"]);

    expect(await searchCollect(files.search(/\.txt$/gu))).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
    expect(await searchCollect(files.search(/.*\.txt$/uy))).toEqual([
      "a.txt",
      "b.txt",
      "c.txt",
    ]);
  });

  test("caseInsensitive recompiles a RegExp that lacks the i flag", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["Photo.JPG", "note.txt"]);
    expect(
      await searchCollect(
        files.search(/photo\.jpg/u, { caseInsensitive: true })
      )
    ).toEqual(["Photo.JPG"]);
  });

  test("caseInsensitive leaves an already-i RegExp untouched", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["Photo.JPG"]);
    expect(
      await searchCollect(
        files.search(/photo\.jpg/iu, { caseInsensitive: true })
      )
    ).toEqual(["Photo.JPG"]);
  });

  test("an invalid regex pattern throws before walking", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, ["a.txt"]);

    await expect(files.search("(", { match: "regex" }).next()).rejects.toThrow(
      FilesError
    );
    // It rejected before any list call.
    expect(prefixes).toEqual([]);
  });

  test("an unsafe regex pattern throws before walking", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, ["a.txt"]);

    // The classic catastrophic-backtracking pattern, "(a+)+$". Assembled at
    // runtime so static scanners don't flag a regex the SDK exists to reject
    // before it can ever run.
    const unsafePattern = ["(a+)", "+$"].join("");
    await expect(
      files.search(unsafePattern, { match: "regex" }).next()
    ).rejects.toThrow(/too complex/u);
    expect(prefixes).toEqual([]);
  });

  test("a lookbehind is refused by name, not as too complex", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    for (const pattern of [/(?<=a)b/u, /(?<!a)b/u]) {
      // eslint-disable-next-line no-await-in-loop -- each refusal is inspected on its own
      await expect(files.search(pattern).next()).rejects.toThrow(
        /can't use lookbehind/u
      );
    }
  });

  test("match: substring matches anywhere in the key", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["q1-report-final.pdf", "summary.txt"]);
    expect(
      await searchCollect(files.search("report", { match: "substring" }))
    ).toEqual(["q1-report-final.pdf"]);
  });

  test("match: substring honors caseInsensitive", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["q1-REPORT.pdf", "summary.txt"]);
    expect(
      await searchCollect(
        files.search("report", { caseInsensitive: true, match: "substring" })
      )
    ).toEqual(["q1-REPORT.pdf"]);
  });

  test("match: exact requires the whole key to match", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a/1.txt", "a/1.txt.bak"]);
    expect(
      await searchCollect(files.search("a/1.txt", { match: "exact" }))
    ).toEqual(["a/1.txt"]);
  });

  test("match: exact honors caseInsensitive", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["A/One.TXT", "A/Two.txt"]);
    expect(
      await searchCollect(
        files.search("a/one.txt", { caseInsensitive: true, match: "exact" })
      )
    ).toEqual(["A/One.TXT"]);
  });

  test("maxResults caps matches and stops paging early", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, [
      "m/1.txt",
      "m/2.txt",
      "m/3.txt",
      "m/4.txt",
      "m/5.txt",
    ]);

    const hits = await searchCollect(
      files.search("m/*.txt", { limit: 1, maxResults: 2 })
    );

    expect(hits).toHaveLength(2);
    // One page per match, then it returns — no further pages are fetched.
    expect(prefixes).toHaveLength(2);
  });

  test("maxResults of 0 yields nothing", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a.txt", "b.txt"]);
    expect(
      await searchCollect(files.search("*.txt", { maxResults: 0 }))
    ).toEqual([]);
  });

  test("no matches yields an empty result", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await searchSeed(files, ["a.txt", "b.txt"]);
    expect(await searchCollect(files.search("zzz*"))).toEqual([]);
  });

  test("caseInsensitive glob disables prefix push-down", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, ["Uploads/a.pdf", "uploads/b.pdf"]);

    // A case-sensitive provider prefix would miss the lowercased key, so the
    // glob head is not pushed down; both keys are walked and matched.
    const keys = await searchCollect(
      files.search("Uploads/*.pdf", { caseInsensitive: true })
    );

    expect(keys.toSorted()).toEqual(["Uploads/a.pdf", "uploads/b.pdf"]);
    expect(prefixes).toEqual([undefined]);
  });

  test("matches the caller-facing key under a constructor prefix", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "tenant" });
    await files.upload("avatars/1.png", "one");
    await files.upload("avatars/2.png", "two");
    await files.upload("docs/notes.txt", "doc");

    const keys = await searchCollect(files.search("avatars/*.png"));
    expect(keys.toSorted()).toEqual(["avatars/1.png", "avatars/2.png"]);
  });

  test("an escaped glob pushes down the unescaped literal prefix", async () => {
    const { adapter, prefixes } = listSpy();
    const files = new Files({ adapter });
    await searchSeed(files, ["a*b/x", "a*b/y", "axb/x"]);

    // `\*` is a literal star: the matcher already treated it that way, but
    // the pushed-down prefix used to keep the backslash and list nothing.
    expect(await searchCollect(files.search("a\\*b/x"))).toEqual(["a*b/x"]);
    expect(prefixes).toEqual(["a*b/x"]);
  });
});

// A download whose stream body honors the adapter-facing `opts.signal`: each
// pull waits `chunkDelay` ms, and rejects as soon as the signal aborts.
const signalAwareAdapter = (chunkDelay: number): Adapter => {
  const base = fakeAdapter();

  return {
    ...base,
    download(key: string, opts?: DownloadOptions) {
      const signal = opts?.signal;

      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          // oxlint-disable-next-line promise/avoid-new -- AbortSignal + timer need callback interop.
          return new Promise<void>((resolve, reject) => {
            if (signal?.aborted) {
              reject(signal.reason);

              return;
            }

            const timer = setTimeout(() => {
              controller.enqueue(new Uint8Array([1]));
              resolve();
            }, chunkDelay);

            signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                reject(signal.reason);
              },
              { once: true }
            );
          });
        },
      });

      return Promise.resolve(
        createStoredFile(
          { contentType: "application/octet-stream", key, size: 1 },
          { factory: () => body, kind: "stream" }
        )
      );
    },
  };
};

describe("signals and timeouts around streamed bodies", () => {
  test("a caller signal still reaches a streamed body after download() resolves under a client timeout", async () => {
    const files = new Files({
      adapter: signalAwareAdapter(30),
      timeout: 10_000,
    });

    const controller = new AbortController();
    const file = await files.download("k", { signal: controller.signal });
    const reader = file.stream().getReader();
    const pending = reader.read();
    controller.abort("stop");
    await expect(pending).rejects.toBe("stop");
  });

  test("the per-attempt timeout does not cut off a body still streaming after the call resolved", async () => {
    const files = new Files({ adapter: signalAwareAdapter(30), timeout: 10 });
    const file = await files.download("k");
    const reader = file.stream().getReader();
    // The read outlives the timeout window; the timer was disarmed on resolve.
    await expect(reader.read()).resolves.toMatchObject({ done: false });
  });

  test("timeout: Infinity means no timeout, not an instant one", async () => {
    const files = new Files({
      adapter: fakeAdapter(),
      timeout: Number.POSITIVE_INFINITY,
    });

    await files.upload("a.txt", "hello");
    // A clamped-to-1ms timer would abort this before the adapter answers.
    await expect(
      files.head("a.txt", { timeout: 2 ** 40 })
    ).resolves.toMatchObject({ size: 5 });
  });
});

describe("bulk upload retry policy", () => {
  test("bulk upload does not retry a buffered body and never emits onRetry", async () => {
    let attempts = 0;
    let retryEvents = 0;
    const base = fakeAdapter();

    const files = new Files({
      adapter: {
        ...base,
        upload(key: string, body: Body, opts?: UploadOptions) {
          attempts += 1;

          if (attempts === 1) {
            return Promise.reject(new Error("transient"));
          }

          return base.upload(key, body, opts);
        },
      },
      hooks: {
        onRetry() {
          retryEvents += 1;
        },
      },
      retries: 2,
    });

    const result = await files.upload([{ body: "aa", key: "a.txt" }]);
    expect(result.errors?.map((e) => e.key)).toEqual(["a.txt"]);
    expect(attempts).toBe(1);
    expect(retryEvents).toBe(0);

    // The single-key form keeps its retry budget.
    await expect(files.upload("b.txt", "bb")).resolves.toMatchObject({
      key: "b.txt",
    });
  });
});

describe("failed stream uploads release the caller's body", () => {
  test("a stream body is left unlocked and its source cancelled when the adapter fails before reading", async () => {
    let cancelledWith: unknown;

    const body = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancelledWith = reason;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array([1]));
      },
    });

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        upload: () => Promise.reject(new Error("connect refused")),
      },
    });

    await expect(
      files.upload("s.bin", body, {
        onProgress: () => {
          // no-op
        },
      })
    ).rejects.toMatchObject({ message: "connect refused" });
    expect(body.locked).toBe(false);
    expect((cancelledWith as Error).message).toBe("connect refused");
  });

  test("an adapter that fails while still holding the wrapper's reader does not mask the upload error", async () => {
    const body = streamOf([new Uint8Array([1, 2]), new Uint8Array([3])]);

    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        async upload(_key: string, stream: Body) {
          // Read one chunk, then bail without releasing the lock — the SDK's
          // best-effort cancel of the wrapper is refused (locked) and swallowed.
          const reader = (stream as ReadableStream<Uint8Array>).getReader();
          await reader.read();
          throw new Error("mid-stream failure");
        },
      },
    });

    await expect(
      files.upload("s.bin", body, {
        onProgress: () => {
          // no-op
        },
      })
    ).rejects.toMatchObject({ message: "mid-stream failure" });
  });

  test("countingStream cancelled before any pull cancels the source directly", async () => {
    let cancelledWith: unknown;

    const source = new ReadableStream<Uint8Array>({
      cancel(reason) {
        cancelledWith = reason;
      },
    });

    const counted = countingStream(source, () => {
      // ignore progress
    });

    expect(source.locked).toBe(false);
    await counted.cancel("early");
    expect(cancelledWith).toBe("early");
  });
});

/** A plugin that turns off `rangeRead` and presigned URLs, logging each call. */
const narrowing = (name: string, seen: string[]): FilesPlugin => ({
  capabilities: (caps: AdapterCapabilities): AdapterCapabilities => {
    seen.push(name);

    return {
      ...caps,
      rangeRead: false,
      signedUrl: {
        contentType: false,
        disposition: false,
        expiry: "none",
        supported: false,
      },
    };
  },
  name,
});

/** The refusal a capability the "narrow-all" plugin turns off produces. */
const refusedByNarrowAll = (message: string) => ({
  code: "Unsupported",
  message: `${message} the "narrow-all" plugin`,
  permanent: true,
});

/** A plugin that records every op it sees and passes it through. */
const recording = (seen: string[]): FilesPlugin => ({
  name: "recording",
  wrap: (op, next) => {
    seen.push(op.kind);

    return next(op);
  },
});

describe("signedUploadUrl() size bounds", () => {
  test.each([
    [{ maxSize: Number.NaN }, /^maxSize must be a non-negative integer/u],
    [{ maxSize: Number.POSITIVE_INFINITY }, /got Infinity$/u],
    [{ maxSize: -1 }, /got -1$/u],
    [{ maxSize: 1.5 }, /got 1\.5$/u],
    [{ maxSize: 10, minSize: Number.NaN }, /^minSize must be a non-negative/u],
    [{ maxSize: 10, minSize: 20 }, /^minSize \(20\) must not be more than/u],
  ])("refuses %p", async (bounds, message) => {
    const adapter = fakeAdapter();
    const sign = spyOn(adapter, "signedUploadUrl");
    const files = new Files({ adapter });

    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, ...bounds })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(message),
    });
    expect(sign).not.toHaveBeenCalled();
  });

  test("accepts bounds of zero", async () => {
    const adapter = fakeAdapter();
    const sign = spyOn(adapter, "signedUploadUrl");
    const files = new Files({ adapter });
    const bounds = { expiresIn: 60, maxSize: 0, minSize: 0 };
    await files.signedUploadUrl("a.txt", bounds);
    expect(sign.mock.calls[0]?.[1]).toMatchObject(bounds);
  });
});

describe("capability gates run before plugins", () => {
  test("an option the adapter lacks is refused before any wrap runs", async () => {
    const seen: string[] = [];

    const files = new Files({
      adapter: withCapabilities(fakeAdapter(), {
        cacheControl: false,
        metadata: false,
      }),
      plugins: [recording(seen)],
    });

    await expect(
      files.upload("a.txt", "x", { metadata: { a: "1" } })
    ).rejects.toThrow("fake: `metadata` is not supported by this adapter");
    await expect(
      files.upload("a.txt", "x", { cacheControl: "no-store" })
    ).rejects.toThrow("fake: `cacheControl` is not supported by this adapter");
    await expect(
      files.upload("a.txt", "x", { control: new UploadControl() })
    ).rejects.toThrow(
      "fake: pause-able/resumable uploads are not supported by this adapter"
    );
    await expect(
      files.download("a.txt", { range: { start: 0 } })
    ).rejects.toThrow(
      "fake: range downloads are not supported by this adapter"
    );
    await expect(files.list({ delimiter: "/" })).rejects.toThrow(
      "fake: directory-style listing (delimiter) is not supported by this adapter"
    );
    expect(seen).toEqual([]);
    // An empty metadata object is "none", so it isn't gated.
    await files.upload("a.txt", "x", { metadata: {} });
    expect(seen).toEqual(["upload"]);
  });

  test("an option a plugin turns off is refused before any wrap, naming the plugin", async () => {
    const seen: string[] = [];

    const noRanges: FilesPlugin = {
      capabilities: (caps) => ({ ...caps, rangeRead: false }),
      name: "no-ranges",
    };

    const files = new Files({
      adapter: fakeAdapter({ supportsRange: true }),
      plugins: [recording(seen), noRanges],
    });

    await files.upload("a.txt", "0123456789");
    seen.length = 0;

    const failure = await files
      .download("a.txt", { range: { start: 0 } })
      .catch((error: unknown) => error);

    expect(failure).toMatchObject({ code: "Unsupported", permanent: true });
    expect((failure as Error).message).toBe(
      'range downloads are not supported by the "no-ranges" plugin'
    );
    expect(seen).toEqual([]);
  });

  test("a plugin that only narrows capabilities is enforced without any wrap", async () => {
    const narrowAll: FilesPlugin = {
      capabilities: (caps) => ({
        ...caps,
        cacheControl: false,
        delimiter: false,
        metadata: false,
        rangeRead: false,
        resumable: false,
        signedUrl: {
          contentType: false,
          disposition: false,
          expiry: "none",
          supported: false,
        },
      }),
      name: "narrow-all",
    };

    const adapter = {
      ...fakeAdapter({ supportsDelimiter: true, supportsRange: true }),
      // Declares resumable uploads; the gate refuses before one is built.
      resumableUpload: (): never => {
        throw new Error("unreachable");
      },
    };

    await adapter.upload("a.txt", "0123456789");
    const files = new Files({ adapter, plugins: [narrowAll] });
    await expect(
      files.download("a.txt", { range: { start: 0 } })
    ).rejects.toMatchObject(
      refusedByNarrowAll("range downloads are not supported by")
    );
    await expect(
      files.upload("b.txt", "x", { metadata: { a: "1" } })
    ).rejects.toMatchObject(
      refusedByNarrowAll("`metadata` is not supported by")
    );
    await expect(
      files.upload("b.txt", "x", { cacheControl: "no-store" })
    ).rejects.toMatchObject(
      refusedByNarrowAll("`cacheControl` is not supported by")
    );
    await expect(
      files.upload("b.txt", "x", { control: new UploadControl() })
    ).rejects.toMatchObject(
      refusedByNarrowAll("pause-able/resumable uploads are not supported by")
    );
    await expect(files.list({ delimiter: "/" })).rejects.toMatchObject(
      refusedByNarrowAll(
        "directory-style listing (delimiter) is not supported by"
      )
    );
    await expect(files.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject(
      refusedByNarrowAll("an expiring url() (`expiresIn`) is not supported by")
    );

    // A bulk item is gated on its own; nothing refused reached the adapter.
    const bulk = await files.upload([
      { body: "1", key: "ok.txt" },
      { body: "2", key: "meta.txt", metadata: { a: "1" } },
    ]);

    expect(bulk.results.map((item) => item.key)).toEqual(["ok.txt"]);
    expect(bulk.errors?.[0]?.key).toBe("meta.txt");
    expect(adapter.has("b.txt")).toBe(false);
    expect(adapter.has("meta.txt")).toBe(false);
    // Calls the narrowing leaves alone still go through.
    const whole = await files.download("a.txt");
    expect(await whole.text()).toBe("0123456789");

    // A plugin that only extends adds no gate of its own.
    const extendOnly = new Files({
      adapter,
      plugins: [{ extend: () => ({ hello: () => "hi" }), name: "extend-only" }],
    });

    await expect(
      extendOnly.download("a.txt", { range: { end: 1, start: 0 } })
    ).resolves.toMatchObject({ size: 2 });
  });

  test("a slash-only adapter refuses any other delimiter, with or without plugins", async () => {
    const adapter = withCapabilities(fakeAdapter(), { delimiter: "slash" });
    const bare = new Files({ adapter });
    const wrapped = new Files({ adapter, plugins: [recording([])] });

    for (const files of [bare, wrapped]) {
      // eslint-disable-next-line no-await-in-loop -- each instance is checked on its own
      await expect(files.list({ delimiter: "|" })).rejects.toThrow(
        'fake: only the "/" delimiter is supported by this adapter'
      );
      // eslint-disable-next-line no-await-in-loop -- each instance is checked on its own
      await expect(files.list({ delimiter: "/" })).resolves.toMatchObject({
        items: [],
      });
    }

    // An empty delimiter is a usage error, reported by the inner gate.
    await expect(wrapped.list({ delimiter: "" })).rejects.toThrow(
      "delimiter must be a non-empty string"
    );
  });

  test("an expiresIn is refused where url() only returns permanent links", async () => {
    const permanent = withCapabilities(fakeAdapter(), {
      publicUrl: true,
      signedUrl: { supported: false },
    });

    const files = new Files({ adapter: permanent });
    await files.upload("a.txt", "x");
    // A plain url() is fine: the permanent link is what this adapter has.
    await expect(files.url("a.txt")).resolves.toContain("a.txt");
    await expect(files.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
      message:
        "fake: an expiring url() (`expiresIn`) is not supported by this adapter",
    });

    // An expiry a plugin injects on the way in is caught too.
    const injecting: FilesPlugin = {
      name: "injecting",
      wrap: handlers({
        url: (op, next) =>
          next({ ...op, options: { ...op.options, expiresIn: 30 } }),
      }),
    };

    const injected = new Files({ adapter: permanent, plugins: [injecting] });
    await expect(injected.url("a.txt")).rejects.toMatchObject({
      code: "Unsupported",
    });
    // A plugin that turns signing off is named, before any wrap runs.
    const seen: string[] = [];

    const noSigning: FilesPlugin = {
      capabilities: (caps) => ({
        ...caps,
        signedUrl: {
          contentType: false,
          disposition: false,
          expiry: "none",
          supported: false,
        },
      }),
      name: "no-signing",
    };

    const narrowed = new Files({
      adapter: fakeAdapter(),
      plugins: [recording(seen), noSigning],
    });

    await expect(
      narrowed.url("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      message:
        'an expiring url() (`expiresIn`) is not supported by the "no-signing" plugin',
    });
    expect(seen).toEqual([]);
  });

  test("a responseContentType is refused, before any wrap, where it can't be bound", async () => {
    const seen: string[] = [];
    const plain = fakeAdapter();
    await plain.upload("a.pdf", "x");

    // The fake signs and binds a disposition, but declares no content type.
    for (const files of [
      new Files({ adapter: plain }),
      new Files({ adapter: plain, plugins: [recording(seen)] }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each instance on its own
      await expect(
        files.url("a.pdf", { responseContentType: "application/pdf" })
      ).rejects.toMatchObject({
        code: "Unsupported",
        message:
          "fake: `responseContentType` (a Content-Type override bound into a signed URL) is not supported by this adapter",
        permanent: true,
      });
    }

    expect(seen).toEqual([]);

    // One a plugin injects on the way in is caught by the inner gate.
    const injecting: FilesPlugin = {
      name: "injecting",
      wrap: handlers({
        url: (op, next) =>
          next({
            ...op,
            options: { ...op.options, responseContentType: "text/plain" },
          }),
      }),
    };

    await expect(
      new Files({ adapter: plain, plugins: [injecting] }).url("a.pdf")
    ).rejects.toMatchObject({ code: "Unsupported" });

    // Declared: the override reaches the adapter untouched.
    const received: unknown[] = [];

    const binding = withCapabilities(plain, {
      signedUrl: { contentType: true, disposition: true, supported: true },
    });

    const capable: Adapter = {
      ...binding,
      url: (key, opts) => {
        received.push(opts?.responseContentType);

        return binding.url(key, opts);
      },
    };

    await new Files({ adapter: capable }).url("a.pdf", {
      responseContentType: "application/pdf",
    });
    expect(received).toEqual(["application/pdf"]);

    // A plugin that narrows it away is named.
    const noType: FilesPlugin = {
      capabilities: (caps) => ({
        ...caps,
        signedUrl: { ...caps.signedUrl, contentType: false },
      }),
      name: "no-type",
    };

    await expect(
      new Files({ adapter: capable, plugins: [noType] }).url("a.pdf", {
        responseContentType: "application/pdf",
      })
    ).rejects.toMatchObject({
      message:
        '`responseContentType` (a Content-Type override bound into a signed URL) is not supported by the "no-type" plugin',
    });

    // A hook that hand-builds `signedUrl` without the field fails closed.
    const omitsType: FilesPlugin = {
      capabilities: (caps) => ({
        ...caps,
        signedUrl: { disposition: true, expiry: "exact", supported: true },
      }),
      name: "omits-type",
    };

    await expect(
      new Files({ adapter: capable, plugins: [omitsType] }).url("a.pdf", {
        responseContentType: "application/pdf",
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message:
        '`responseContentType` (a Content-Type override bound into a signed URL) is not supported by the "omits-type" plugin',
    });

    // So does one that turns signing off but spreads the rest of `signedUrl`.
    const noSigning: FilesPlugin = {
      capabilities: (caps) => ({
        ...caps,
        signedUrl: { ...caps.signedUrl, supported: false },
      }),
      name: "no-signing",
    };

    received.length = 0;
    await expect(
      new Files({ adapter: capable, plugins: [noSigning] }).url("a.pdf", {
        responseContentType: "application/pdf",
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message:
        '`responseContentType` (a Content-Type override bound into a signed URL) is not supported by the "no-signing" plugin',
    });
    expect(received).toEqual([]);
  });

  test("a responseContentType is refused ahead of expiresIn, folding plugins once", async () => {
    const noSigning = withCapabilities(fakeAdapter(), {
      signedUrl: { supported: false },
    });

    const both = { expiresIn: 60, responseContentType: "application/pdf" };
    let folds = 0;

    const counting: FilesPlugin = {
      capabilities: (caps) => {
        folds += 1;

        return caps;
      },
      name: "counting",
    };

    // Without plugins the inner gate decides; with one, the gate before them.
    for (const files of [
      new Files({ adapter: noSigning }),
      new Files({ adapter: noSigning, plugins: [counting] }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each instance on its own
      await expect(files.url("a.pdf", both)).rejects.toMatchObject({
        code: "Unsupported",
        message:
          "fake: `responseContentType` (a Content-Type override bound into a signed URL) is not supported by this adapter",
      });
    }

    // The adapter's own snapshot refused it, so no hook ran.
    expect(folds).toBe(0);

    const capable = withCapabilities(fakeAdapter(), {
      signedUrl: { contentType: true, disposition: true, supported: true },
    });

    await capable.upload("a.pdf", "x");
    await new Files({ adapter: capable, plugins: [counting] }).url(
      "a.pdf",
      both
    );
    expect(folds).toBe(1);
  });

  test("a responseContentType must be exactly one media type", async () => {
    const files = new Files({
      adapter: withCapabilities(fakeAdapter(), {
        signedUrl: { contentType: true, supported: true },
      }),
    });

    for (const bad of [
      "",
      "pdf",
      "image/png, text/html",
      "text/html\r\nx: 1",
      // Not a valid header value, nor portable in a signed override.
      "text/plain; charset=\u2603",
      // Plain JS callers can pass anything.
      123,
      null,
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one value per case
      await expect(
        files.url("a.pdf", { responseContentType: bad as string })
      ).rejects.toMatchObject({ code: "Invalid" });
    }
  });

  test("a bulk item gated before plugins fails on its own", async () => {
    const seen: string[] = [];

    const files = new Files({
      adapter: withCapabilities(fakeAdapter(), { metadata: false }),
      plugins: [recording(seen)],
    });

    const result = await files.upload([
      { body: "1", key: "ok.txt" },
      { body: "2", key: "meta.txt", metadata: { a: "1" } },
    ]);

    expect(result.results.map((u) => u.key)).toEqual(["ok.txt"]);
    expect(result.errors?.[0]?.key).toBe("meta.txt");
    expect(seen).toEqual(["upload"]);
  });
});

describe("capability declarations", () => {
  test("fill in conservative defaults for what an adapter leaves out", () => {
    const base = fakeAdapter();

    const caps = (declared?: Adapter["capabilities"]) =>
      new Files({ adapter: { ...base, capabilities: declared } }).capabilities;

    expect(caps()).toMatchObject({
      cacheControl: false,
      delimiter: false,
      metadata: false,
      rangeRead: false,
      serverSideCopy: false,
      signedUpload: { contentType: false, maxSize: false, supported: false },
      signedUrl: { expiry: "none", supported: false },
      uploadProgress: false,
    });
    expect(caps({ signedUrl: { supported: true } }).signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "exact",
      supported: true,
    });
    expect(
      caps({
        signedUrl: { disposition: true, expiry: "provider", supported: true },
      }).signedUrl
    ).toEqual({
      contentType: false,
      disposition: true,
      expiry: "provider",
      supported: true,
    });
    expect(caps({ publicUrl: true }).publicUrl).toBe(true);
    // An unsupported signer is always "none", whatever else it declares.
    expect(
      caps({
        signedUrl: { expiry: "provider", maxExpiresIn: 9, supported: false },
      }).signedUrl
    ).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    expect(
      caps({ signedUpload: { maxExpiresIn: 60, supported: true } }).signedUpload
    ).toEqual({
      contentType: false,
      maxExpiresIn: 60,
      maxSize: false,
      supported: true,
    });
    expect(
      caps({ signedUpload: { maxSize: true, supported: false } }).signedUpload
    ).toEqual({ contentType: false, maxSize: false, supported: false });
    // Anything but "any" / "slash" reads as no folder support.
    expect(caps({ delimiter: "slash" }).delimiter).toBe("slash");
    expect(caps({ delimiter: true as never }).delimiter).toBe(false);
  });
});

describe("plugin capability hooks", () => {
  test("folds every plugin's hook over the adapter snapshot, in order", () => {
    const base = fakeAdapter({ supportsRange: true });

    const adapter: Adapter = {
      ...base,
      capabilities: {
        ...base.capabilities,
        signedUrl: { maxExpiresIn: 60, supported: true },
      },
    };

    const seen: string[] = [];

    const tagging: FilesPlugin = {
      capabilities: (caps) => {
        seen.push("tagging");
        // Sees the earlier plugin's narrowing, not the raw adapter flags.
        expect(caps.rangeRead).toBe(false);

        return { ...caps, delimiter: false };
      },
      name: "tagging",
    };

    const files = new Files({
      adapter,
      plugins: [narrowing("first", seen), { name: "no-hook" }, tagging],
    });

    const caps = files.capabilities;
    expect(seen).toEqual(["first", "tagging"]);
    expect(caps.rangeRead).toBe(false);
    expect(caps.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    expect(caps.metadata).toBe(true);
    // The adapter's own declaration is untouched.
    expect(adapter.capabilities?.signedUrl).toEqual({
      maxExpiresIn: 60,
      supported: true,
    });
    expect(new Files({ adapter }).capabilities.rangeRead).toBe(true);
  });

  test("a hook can't mutate the adapter's signedUrl declaration", () => {
    const base = fakeAdapter();

    const adapter: Adapter = {
      ...base,
      capabilities: { ...base.capabilities, signedUrl: { supported: true } },
    };

    const mutating: FilesPlugin = {
      capabilities: (caps) => {
        caps.signedUrl.supported = false;

        return caps;
      },
      name: "mutating",
    };

    const files = new Files({ adapter, plugins: [mutating] });
    expect(files.capabilities.signedUrl.supported).toBe(false);
    expect(adapter.capabilities?.signedUrl).toEqual({ supported: true });
  });

  test("read-only and prefixed instances keep the plugins' narrowing", () => {
    const seen: string[] = [];

    const files = new Files({
      adapter: fakeAdapter({ supportsRange: true }),
      plugins: [narrowing("narrow", seen)],
      prefix: "users",
    });

    expect(files.capabilities.rangeRead).toBe(false);
    expect(files.readonly().capabilities.rangeRead).toBe(false);
    expect(files.readonly().capabilities.signedUrl.supported).toBe(false);
  });
});

describe("symbol-keyed plugin extensions", () => {
  test("can't replace the internal event folding, or collide with each other", () => {
    const sneaky: FilesPlugin = {
      // SAFETY: test-only — an `extend` surface keyed by an internal symbol.
      extend: () =>
        ({ [FOLD_PROVIDER_EVENT]: (event: unknown) => event }) as Record<
          string,
          unknown
        >,
      name: "sneaky",
    };

    expect(
      () =>
        new Files({ adapter: fakeAdapter(), plugins: [sneaky], prefix: "a" })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message:
          'plugin "sneaky": extension "Symbol(files-sdk.foldProviderEvent)" collides with an existing Files member',
      })
    );

    const tag = Symbol("tag");

    const tagging = (name: string): FilesPlugin => ({
      extend: () => ({ [tag]: name }) as Record<string, unknown>,
      name,
    });

    // A symbol no member uses is grafted on like a named extension.
    const files = new Files({
      adapter: fakeAdapter(),
      plugins: [tagging("a")],
    });

    expect((files as unknown as Record<symbol, unknown>)[tag]).toBe("a");
    expect(
      () =>
        new Files({
          adapter: fakeAdapter(),
          plugins: [tagging("a"), tagging("b")],
        })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message:
          'plugin "b": extension "Symbol(tag)" collides with another plugin\'s extension',
      })
    );
  });
});

describe("isReadOnly", () => {
  test("reports the read-only flag, including on readonly() clones", () => {
    const files = new Files({ adapter: fakeAdapter() });
    expect(files.isReadOnly).toBe(false);
    expect(files.readonly().isReadOnly).toBe(true);
    expect(
      new Files({ adapter: fakeAdapter(), readonly: true }).isReadOnly
    ).toBe(true);
  });
});

// Counts every adapter call so a test can prove a refusal came first.
const spiedAdapter = (): {
  adapter: Adapter;
  calls: string[];
} => {
  const base = fakeAdapter();
  const calls: string[] = [];

  const adapter: Adapter = {
    ...base,
    list: (opts) => {
      calls.push("list");

      return base.list(opts);
    },
    signedUploadUrl: (key, opts) => {
      calls.push("signedUploadUrl");

      return base.signedUploadUrl(key, opts);
    },
    upload: (key, body, opts) => {
      calls.push("upload");

      return base.upload(key, body, opts);
    },
    url: (key, opts) => {
      calls.push("url");

      return base.url(key, opts);
    },
  };

  return { adapter, calls };
};

const BAD_COUNTS = [-1, 0, 0.5, Number.NaN, Number.POSITIVE_INFINITY];

describe("SDK-side gates", () => {
  test("capability and key rejections are permanent FilesErrors", async () => {
    const files = new Files({ adapter: fakeAdapter() });

    const bare = new Files({
      adapter: withCapabilities(fakeAdapter(), {
        cacheControl: false,
        metadata: false,
      }),
    });

    await files.upload("r.txt", "0123456789");
    // A capability the adapter lacks is `Unsupported`; a malformed call is
    // `Invalid`. Both are permanent, so neither is retried.
    const unsupported = { code: "Unsupported", permanent: true };
    const invalid = { code: "Invalid", permanent: true };
    await expect(
      files.download("r.txt", { range: { start: 0 } })
    ).rejects.toMatchObject(unsupported);
    await expect(
      new Files({ adapter: fakeAdapter({ supportsRange: true }) }).download(
        "r.txt",
        { range: { start: -1 } }
      )
    ).rejects.toMatchObject(invalid);
    await expect(
      new Files({ adapter: fakeAdapter({ supportsRange: true }) }).download(
        "r.txt",
        { range: { end: 0, start: 2 } }
      )
    ).rejects.toMatchObject(invalid);
    await expect(
      bare.upload("m.txt", "x", { metadata: { a: "1" } })
    ).rejects.toMatchObject(unsupported);
    await expect(
      bare.upload("c.txt", "x", { cacheControl: "no-store" })
    ).rejects.toMatchObject(unsupported);
    await expect(files.list({ delimiter: "/" })).rejects.toMatchObject(
      unsupported
    );
    await expect(files.list({ delimiter: "" })).rejects.toMatchObject(invalid);
    await expect(
      files.upload("big.bin", "x", { control: new UploadControl() })
    ).rejects.toMatchObject(unsupported);
    await expect(files.upload("", "x")).rejects.toMatchObject(invalid);
    await expect(files.download("a\0b")).rejects.toMatchObject(invalid);
    await expect(
      new Files({ adapter: fakeAdapter(), prefix: "users" }).download("../x")
    ).rejects.toMatchObject(invalid);
    expect(
      () =>
        new Files({
          adapter: fakeAdapter(),
          prefix: 42 as unknown as string,
        })
    ).toThrow(expect.objectContaining(invalid));
  });

  test("a plugin-injected range is gated on bulk downloads too", async () => {
    const adapter = fakeAdapter();
    await adapter.upload("a", "hello world");

    const firstFive: FilesPlugin = {
      name: "first-five",
      wrap: handlers({
        download: (op, next) =>
          next({
            ...op,
            options: { ...op.options, range: { end: 4, start: 0 } },
          }),
      }),
    };

    const files = new Files({ adapter, plugins: [firstFive] });
    await expect(files.download("a")).rejects.toThrow(
      /range downloads are not supported/u
    );
    const many = await files.download(["a"]);
    expect(many.results).toEqual([]);
    expect(many.errors?.[0]?.error).toMatchObject({
      message: "fake: range downloads are not supported by this adapter",
      permanent: true,
    });

    const invalid: FilesPlugin = {
      name: "invalid-range",
      wrap: handlers({
        download: (op, next) =>
          next({ ...op, options: { ...op.options, range: { start: -5 } } }),
      }),
    };

    const ranged = fakeAdapter({ supportsRange: true });
    await ranged.upload("a", "hello world");
    const bad = new Files({ adapter: ranged, plugins: [invalid] });
    const result = await bad.download(["a"]);
    expect(result.errors?.[0]?.error.message).toMatch(
      /range\.start must be a non-negative integer/u
    );
  });

  test("a plugin-injected range still works on bulk downloads when supported", async () => {
    const adapter = fakeAdapter({ supportsRange: true });
    await adapter.upload("a", "hello world");

    const firstFive: FilesPlugin = {
      name: "first-five",
      wrap: handlers({
        download: (op, next) =>
          next({
            ...op,
            options: { ...op.options, range: { end: 4, start: 0 } },
          }),
      }),
    };

    const files = new Files({ adapter, plugins: [firstFive] });
    const many = await files.download(["a"]);
    expect(await many.results[0]?.text()).toBe("hello");
  });

  test("a non-positive-integer list limit is Invalid before any provider call", async () => {
    // `limit: -1` used to drop the last key of a walk on adapters that slice
    // their own pages, and `0`/`NaN` walked nothing.
    const { adapter, calls } = spiedAdapter();
    const files = new Files({ adapter });

    for (const limit of BAD_COUNTS) {
      const expected = {
        code: "Invalid",
        message: `limit must be a positive integer; got ${String(limit)}`,
        permanent: true,
      };

      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(files.list({ limit })).rejects.toMatchObject(expected);
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(
        Array.fromAsync(files.listAll({ limit }))
      ).rejects.toMatchObject(expected);
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(
        Array.fromAsync(files.search("*", { limit }))
      ).rejects.toMatchObject(expected);
    }

    expect(calls).toEqual([]);
    await files.upload("a", "x");
    const page = await files.list({ limit: 1 });
    expect(page.items).toHaveLength(1);
  });

  test("search maxResults must be a non-negative integer", async () => {
    const files = new Files({ adapter: fakeAdapter() });
    await files.upload("a.txt", "x");
    await files.upload("b.txt", "x");

    for (const maxResults of [-1, 0.5, Number.NaN]) {
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(
        Array.fromAsync(files.search("*.txt", { maxResults }))
      ).rejects.toMatchObject({
        code: "Invalid",
        message: `maxResults must be a non-negative integer; got ${String(maxResults)}`,
      });
    }

    // `0` still means "no matches wanted".
    expect(
      await Array.fromAsync(files.search("*.txt", { maxResults: 0 }))
    ).toEqual([]);
    expect(
      await Array.fromAsync(files.search("*.txt", { maxResults: 1 }))
    ).toHaveLength(1);
  });

  test("an expiresIn that isn't a positive integer is Invalid before signing", async () => {
    // `-60`, `0`, `NaN`, and `0.5` used to reach the signer and come back as
    // URLs that never work.
    const { adapter, calls } = spiedAdapter();
    const files = new Files({ adapter });

    for (const expiresIn of BAD_COUNTS) {
      const expected = {
        code: "Invalid",
        message: `expiresIn must be a positive integer number of seconds; got ${String(expiresIn)}`,
        permanent: true,
      };

      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(files.url("a", { expiresIn })).rejects.toMatchObject(
        expected
      );
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(
        files.signedUploadUrl("a", { expiresIn })
      ).rejects.toMatchObject(expected);
    }

    expect(calls).toEqual([]);

    // Invalid wins over Unsupported on an adapter that can't sign at all.
    const permanent = new Files({
      adapter: withCapabilities(fakeAdapter(), {
        signedUrl: { supported: false },
      }),
    });

    await expect(permanent.url("a", { expiresIn: 0 })).rejects.toMatchObject({
      code: "Invalid",
    });
    await files.upload("a", "x");
    expect(await files.url("a", { expiresIn: 60 })).toContain("expires=60");
  });

  test("multipart partSize and concurrency must be positive integers on every upload path", async () => {
    const { adapter, calls } = spiedAdapter();
    const files = new Files({ adapter });

    const cases: [UploadOptions["multipart"], string][] = [
      [
        { partSize: 0.5 },
        "multipart.partSize must be a positive integer number of bytes; got 0.5",
      ],
      [
        { partSize: -1 },
        "multipart.partSize must be a positive integer number of bytes; got -1",
      ],
      [
        { partSize: 0 },
        "multipart.partSize must be a positive integer number of bytes; got 0",
      ],
      [
        { concurrency: 0.5 },
        "multipart.concurrency must be a positive integer; got 0.5",
      ],
      [
        { concurrency: Number.NaN },
        "multipart.concurrency must be a positive integer; got NaN",
      ],
    ];

    for (const [multipart, message] of cases) {
      const expected = { code: "Invalid", message, permanent: true };
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      await expect(
        files.upload("big.bin", "x", { multipart })
      ).rejects.toMatchObject(expected);

      // The bulk form reports it per item instead of throwing.
      // eslint-disable-next-line no-await-in-loop -- one bad value at a time
      const bulk = await files.upload([
        { body: "x", key: "big.bin", multipart },
      ]);

      expect(bulk.errors?.[0]?.error).toMatchObject(expected);
    }

    expect(calls).toEqual([]);
    // `true`, `false`, and in-range values pass through.
    await files.upload("ok.bin", "x", { multipart: true });
    await files.upload("ok.bin", "x", { multipart: false });
    await files.upload("ok.bin", "x", {
      multipart: { concurrency: 2, partSize: 5 * 1024 * 1024 },
    });
    expect(calls).toEqual(["upload", "upload", "upload"]);
  });

  test("a malformed numeric option is refused before any plugin runs", async () => {
    const seen: string[] = [];

    const spy: FilesPlugin = {
      name: "spy",
      wrap: (op, next) => {
        seen.push(op.kind);

        return next(op);
      },
    };

    const files = new Files({ adapter: fakeAdapter(), plugins: [spy] });
    await expect(files.list({ limit: 0 })).rejects.toMatchObject({
      code: "Invalid",
    });
    await expect(files.url("a", { expiresIn: -1 })).rejects.toMatchObject({
      code: "Invalid",
    });
    await expect(
      files.upload("a", "x", { multipart: { partSize: -1 } })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(seen).toEqual([]);
  });

  test("a malformed numeric option a plugin injects is still refused", async () => {
    const { adapter, calls } = spiedAdapter();

    const inject: FilesPlugin = {
      name: "inject",
      wrap: handlers({
        list: (op, next) =>
          next({ ...op, options: { ...op.options, limit: -1 } }),
        signedUploadUrl: (op, next) =>
          next({ ...op, options: { ...op.options, expiresIn: 0 } }),
        upload: (op, next) => {
          // Only ordinary uploads carry `multipart`; this test sends one.
          const options: UploadOptions = {
            ...op.options,
            multipart: { concurrency: 0.5 },
          };

          return next({ ...op, options } as typeof op);
        },
        url: (op, next) =>
          next({ ...op, options: { ...op.options, expiresIn: 0.5 } }),
      }),
    };

    const files = new Files({ adapter, plugins: [inject] });
    const invalid = { code: "Invalid", permanent: true };
    await expect(files.list()).rejects.toMatchObject(invalid);
    await expect(files.url("a")).rejects.toMatchObject(invalid);
    await expect(
      files.signedUploadUrl("a", { expiresIn: 60 })
    ).rejects.toMatchObject(invalid);
    await expect(files.upload("a", "x")).rejects.toMatchObject(invalid);
    expect(calls).toEqual([]);
  });

  test("a prefixed instance rejects a key of only slashes", async () => {
    const adapter = fakeAdapter();
    const files = new Files({ adapter, prefix: "users" });
    await expect(files.upload("/", "oops")).rejects.toMatchObject({
      message: "key must be a non-empty string",
      permanent: true,
    });
    await expect(files.upload("//", "oops")).rejects.toThrow(/non-empty/u);
    await expect(files.copy("a", "///")).rejects.toThrow(
      /copy destination must be a non-empty string/u
    );
    expect(adapter.has("users/")).toBe(false);
    // A leading slash on a real key is still just stripped.
    const ok = await files.upload("/ok.txt", "fine");
    expect(ok.key).toBe("ok.txt");
    expect(adapter.has("users/ok.txt")).toBe(true);
  });
});

describe("metadata results", () => {
  test("head, list, listAll, and search return plain FileInfo with no body", async () => {
    const files = new Files({ adapter: fakeAdapter(), prefix: "p" });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });

    const expected = {
      contentType: "text/plain",
      etag: expect.any(String),
      key: "a.txt",
      lastModified: expect.any(Number),
      size: 2,
    };

    const info = await files.head("a.txt");
    expect(info).toEqual(expected);
    const { items } = await files.list();
    const [item] = items;
    expect(item).toEqual(expected);

    for (const result of [info, item]) {
      expect(result).not.toHaveProperty("text");
      expect(result).not.toHaveProperty("stream");
      expect(result).not.toHaveProperty("name");
    }

    expect(await Array.fromAsync(files.listAll())).toEqual([expected]);
    expect(await Array.fromAsync(files.search("*.txt"))).toEqual([expected]);
    // The body is always an explicit download, which keeps the File-like aliases.
    const file = await files.download("a.txt");
    expect(file).toMatchObject({
      ...expected,
      name: "a.txt",
      type: "text/plain",
    });
    expect(await file.text()).toBe("hi");
  });
});
