import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { failover } from "../src/failover/index.js";
import { fs } from "../src/fs/index.js";
import { Files, FilesError, sync } from "../src/index.js";
import type {
  Adapter,
  ListResult,
  StoredFile,
  SyncProgress,
} from "../src/index.js";
import { noteOneFolderListing } from "../src/internal/capabilities.js";
import { tiering } from "../src/tiering/index.js";
import { fakeAdapter, withCapabilities } from "./fake-adapter.js";

const newFiles = (): Files => new Files({ adapter: fakeAdapter() });

const textOf = async (files: Files, key: string): Promise<string> => {
  const file = await files.download(key);

  return file.text();
};

// Like Box: `list()` reads the folder the prefix points into.
const oneFolder = (): Adapter => {
  const adapter = fakeAdapter();
  const listTree = adapter.list.bind(adapter);

  return noteOneFolderListing({
    ...adapter,
    list: async (options) => {
      const page = await listTree(options);
      const prefix = options?.prefix ?? "";
      const folder = prefix.slice(0, prefix.lastIndexOf("/") + 1);

      return {
        ...page,
        items: page.items.filter(
          ({ key }) => !key.slice(folder.length).includes("/")
        ),
      };
    },
  });
};

const keysIn = (files: Files) =>
  Array.fromAsync(files.listAll(), ({ key }) => key);

const mirrorOf = async (source: Files) => {
  const dest = newFiles();

  for (const key of ["photos/a.jpg", "photos/2024/b.jpg"]) {
    // eslint-disable-next-line no-await-in-loop -- one key at a time
    await source.upload(key, key);
    // eslint-disable-next-line no-await-in-loop -- see above
    await dest.upload(key, key);
  }

  await source.upload("photos/new.jpg", "new");

  return dest;
};

describe("sync", () => {
  test("uploads new objects, carrying content type and metadata", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha", {
      contentType: "text/plain",
      metadata: { user: "1" },
    });
    // No metadata, to exercise the body-only path.
    await source.upload("b.txt", "beta");

    const result = await sync(source, dest);

    expect(result.uploaded).toEqual(["a.txt", "b.txt"]);
    expect(result.skipped).toEqual([]);
    expect(result.deleted).toBeUndefined();
    expect(result.errors).toBeUndefined();

    const a = await dest.download("a.txt");
    expect(await a.text()).toBe("alpha");
    expect(a.type).toBe("text/plain");
    expect(a.metadata).toEqual({ user: "1" });
    expect(await textOf(dest, "b.txt")).toBe("beta");
  });

  test("default etag compare skips identical objects and uploads the rest", async () => {
    const source = newFiles();
    const dest = newFiles();
    // Both stores assign the same first-upload etag, so a.txt matches on size
    // and etag and is skipped; b.txt is absent from the destination.
    await source.upload("a.txt", "alpha");
    await dest.upload("a.txt", "alpha");
    await source.upload("b.txt", "beta");

    const result = await sync(source, dest);

    expect(result.skipped).toEqual(["a.txt"]);
    expect(result.uploaded).toEqual(["b.txt"]);
    expect(await textOf(dest, "b.txt")).toBe("beta");
  });

  test("default etag compare re-uploads when etags differ at the same size", async () => {
    const source = newFiles();
    const dest = newFiles();
    // Advance the destination's etag counter so a.txt gets a different etag
    // than the source's, despite identical byte length.
    await dest.upload("filler", "x");
    await dest.upload("a.txt", "OLD!!");
    await source.upload("a.txt", "alpha");

    const result = await sync(source, dest);

    expect(result.uploaded).toEqual(["a.txt"]);
    expect(result.skipped).toEqual([]);
    expect(await textOf(dest, "a.txt")).toBe("alpha");
  });

  test("compare: 'size' skips on matching byte length regardless of content", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    // Same length, different bytes + etag.
    await dest.upload("a.txt", "OLD!!");

    const result = await sync(source, dest, { compare: "size" });

    expect(result.skipped).toEqual(["a.txt"]);
    expect(result.uploaded).toEqual([]);
    // Left untouched, which proves it was skipped rather than overwritten.
    expect(await textOf(dest, "a.txt")).toBe("OLD!!");
  });

  test("a compare function decides skip vs upload per key", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    await source.upload("b.txt", "beta");
    await dest.upload("a.txt", "alpha");
    await dest.upload("b.txt", "beta");

    const result = await sync(source, dest, {
      compare: (s) => s.key === "a.txt",
    });

    expect(result.skipped).toEqual(["a.txt"]);
    expect(result.uploaded).toEqual(["b.txt"]);
  });

  test("prune deletes destination keys absent from the source", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("keep.txt", "fresh");
    await dest.upload("stale.txt", "gone");

    const result = await sync(source, dest, { prune: true });

    expect(result.uploaded).toEqual(["keep.txt"]);
    expect(result.deleted).toEqual(["stale.txt"]);
    expect(await dest.exists("stale.txt")).toBe(false);
    expect(await textOf(dest, "keep.txt")).toBe("fresh");
  });

  test("without prune, extraneous destination keys are left intact", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "a");
    await dest.upload("extra.txt", "x");

    const result = await sync(source, dest);

    expect(result.deleted).toBeUndefined();
    expect(await dest.exists("extra.txt")).toBe(true);
  });

  test("prune with nothing extraneous returns an empty deleted list", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "a");

    const result = await sync(source, dest, { prune: true });

    expect(result.uploaded).toEqual(["a.txt"]);
    expect(result.deleted).toEqual([]);
  });

  test("prune keeps an object the destination lists under another spelling", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "files-sdk-sync-"));

    try {
      const source = newFiles();
      const dest = new Files({ adapter: fs({ root }) });
      await source.upload("a//b.txt", "alpha");

      const first = await sync(source, dest, { compare: "size", prune: true });
      const second = await sync(source, dest, { compare: "size", prune: true });

      expect(first.deleted).toEqual([]);
      expect(second.deleted).toEqual([]);
      expect(await textOf(dest, "a/b.txt")).toBe("alpha");
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });

  test("prune keeps a key that may be the same object in another case until both are listed", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("Photo.jpg", "new");
    await dest.upload("photo.jpg", "old");

    const first = await sync(source, dest, { prune: true });
    expect(first.deleted).toEqual([]);

    const second = await sync(source, dest, { prune: true });
    expect(second.deleted).toEqual(["photo.jpg"]);
    expect(await textOf(dest, "Photo.jpg")).toBe("new");
  });

  test("a leading slash matches the same key on a prefixed destination", async () => {
    const source = newFiles();
    const dest = new Files({ adapter: fakeAdapter(), prefix: "backup" });
    await source.upload("a.txt", "alpha");

    const opts = {
      compare: "size",
      prune: true,
      transformKey: (key: string) => `/mirror/${key}`,
    } as const;

    await sync(source, dest, opts);

    expect(await sync(source, dest, opts)).toEqual({
      deleted: [],
      skipped: ["a.txt"],
      uploaded: [],
    });
    expect(await textOf(dest, "mirror/a.txt")).toBe("alpha");
  });

  test("transformKey remaps keys and destPrefix scopes the prune set", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    // Mirrored namespace, now stale.
    await dest.upload("archive/old.txt", "old");
    // Outside the mirror scope.
    await dest.upload("other/keep.txt", "untouched");

    const result = await sync(source, dest, {
      destPrefix: "archive/",
      prune: true,
      transformKey: (key) => `archive/${key}`,
    });

    expect(result.uploaded).toEqual(["a.txt"]);
    expect(await textOf(dest, "archive/a.txt")).toBe("alpha");
    expect(result.deleted).toEqual(["archive/old.txt"]);
    // The key outside destPrefix is never a prune candidate.
    expect(await dest.exists("other/keep.txt")).toBe(true);
  });

  test("dryRun returns the full plan without mutating either side", async () => {
    const source = newFiles();
    const dest = newFiles();
    // same.txt shares the first-upload etag on both sides, so it's skipped.
    await source.upload("same.txt", "s");
    await source.upload("new.txt", "n");
    await dest.upload("same.txt", "s");
    await dest.upload("stale.txt", "gone");

    const result = await sync(source, dest, { dryRun: true, prune: true });

    expect(result.uploaded).toEqual(["new.txt"]);
    expect(result.skipped).toEqual(["same.txt"]);
    expect(result.deleted).toEqual(["stale.txt"]);
    // Nothing was actually written or removed.
    expect(await dest.exists("new.txt")).toBe(false);
    expect(await dest.exists("stale.txt")).toBe(true);
  });

  test("reports progress once per key across uploaded, skipped, and deleted", async () => {
    const source = newFiles();
    const dest = newFiles();
    // same.txt shares the first-upload etag on both sides, so it's skipped.
    await source.upload("same.txt", "s");
    await source.upload("up.txt", "u");
    await dest.upload("same.txt", "s");
    await dest.upload("stale.txt", "x");

    const events: SyncProgress[] = [];
    await sync(source, dest, {
      onProgress: (event) => events.push(event),
      prune: true,
    });

    expect(events.map((e) => e.done)).toEqual([1, 2, 3]);
    expect(events.every((e) => e.total === 3)).toBe(true);
    const status = Object.fromEntries(events.map((e) => [e.key, e.status]));
    expect(status["same.txt"]).toBe("skipped");
    expect(status["up.txt"]).toBe("uploaded");
    expect(status["stale.txt"]).toBe("deleted");
  });

  test("collects per-key upload failures without throwing", async () => {
    const sourceAdapter = fakeAdapter();
    const original = sourceAdapter.download;

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        download: (key: string): Promise<StoredFile> =>
          key === "bad.txt"
            ? Promise.reject(new FilesError("Provider", "boom"))
            : original(key),
      },
    });

    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    await source.upload("bad.txt", "x");
    await source.upload("c.txt", "gamma");

    const result = await sync(source, dest);

    expect(result.uploaded).toEqual(["a.txt", "c.txt"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0]?.key).toBe("bad.txt");
    expect(result.errors?.[0]?.error).toBeInstanceOf(FilesError);
    expect(await dest.exists("bad.txt")).toBe(false);
  });

  test("a failed destination upload cancels the open source stream", async () => {
    let cancelled = 0;
    const sourceAdapter = fakeAdapter();
    const original = sourceAdapter.download.bind(sourceAdapter);

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        async download(key: string, opts?: unknown): Promise<StoredFile> {
          const file = await original(key, opts as never);

          return {
            ...file,
            stream: () =>
              new ReadableStream<Uint8Array>({
                cancel() {
                  cancelled += 1;
                },
                start() {
                  // Never enqueue: the destination fails before reading.
                },
              }),
          };
        },
      },
    });

    const destAdapter = fakeAdapter();

    const dest = new Files({
      adapter: {
        ...destAdapter,
        upload: () => Promise.reject(new FilesError("Unauthorized", "denied")),
      },
    });

    await source.upload("a.txt", "alpha");

    const result = await sync(source, dest);
    expect(result.uploaded).toEqual([]);
    expect(result.errors).toHaveLength(1);
    expect(cancelled).toBe(1);
  });

  test("a source stream whose cancel throws still reports the upload error", async () => {
    const sourceAdapter = fakeAdapter();
    const original = sourceAdapter.download.bind(sourceAdapter);

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        async download(key: string, opts?: unknown): Promise<StoredFile> {
          const file = await original(key, opts as never);

          return {
            ...file,
            stream: () =>
              new ReadableStream<Uint8Array>({
                cancel() {
                  throw new Error("cancel failed");
                },
                start() {
                  // Never enqueue: the destination fails before reading.
                },
              }),
          };
        },
      },
    });

    const destAdapter = fakeAdapter();

    const dest = new Files({
      adapter: {
        ...destAdapter,
        upload: () => Promise.reject(new FilesError("Unauthorized", "denied")),
      },
    });

    await source.upload("a.txt", "alpha");

    const result = await sync(source, dest);
    expect(result.uploaded).toEqual([]);
    expect(result.errors?.[0]?.error).toMatchObject({ code: "Unauthorized" });
  });

  test("collects prune failures without throwing", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "a");
    // fakeAdapter.deleteMany rejects keys under `fail/`.
    await dest.upload("fail/x", "boom");
    await dest.upload("ok/y", "bye");

    const result = await sync(source, dest, { prune: true });

    expect(result.deleted).toEqual(["ok/y"]);
    expect(result.errors).toHaveLength(1);
    expect(result.errors?.[0]?.key).toBe("fail/x");
    expect(await dest.exists("fail/x")).toBe(true);
  });

  test("reports failed uploads and prunes too, so done reaches total", async () => {
    const sourceAdapter = fakeAdapter();
    const original = sourceAdapter.download;

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        download: (key: string): Promise<StoredFile> =>
          key === "bad.txt"
            ? Promise.reject(new FilesError("Provider", "boom"))
            : original(key),
      },
    });

    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    await source.upload("bad.txt", "x");
    // fakeAdapter.deleteMany rejects keys under `fail/`.
    await dest.upload("fail/x", "boom");
    await dest.upload("ok/y", "bye");

    const events: SyncProgress[] = [];

    const result = await sync(source, dest, {
      concurrency: 1,
      onProgress: (event) => events.push(event),
      prune: true,
    });

    expect(result.errors?.map((e) => e.key)).toEqual(["bad.txt", "fail/x"]);
    expect(events.map((e) => [e.done, e.key, e.status])).toEqual([
      [1, "a.txt", "uploaded"],
      [2, "bad.txt", "failed"],
      [3, "ok/y", "deleted"],
      [4, "fail/x", "failed"],
    ]);
    expect(events.every((e) => e.total === 4)).toBe(true);
  });

  test("stopOnError bails at the first upload failure and skips the prune", async () => {
    const sourceAdapter = fakeAdapter();
    const original = sourceAdapter.download;

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        download: (key: string): Promise<StoredFile> =>
          key === "b.txt"
            ? Promise.reject(new FilesError("Provider", "boom"))
            : original(key),
      },
    });

    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    await source.upload("b.txt", "beta");
    await dest.upload("stale.txt", "x");

    const result = await sync(source, dest, { prune: true, stopOnError: true });

    expect(result.uploaded).toEqual(["a.txt"]);
    expect(result.errors?.map((e) => e.key)).toEqual(["b.txt"]);
    // The prune phase never runs after a bailed upload phase.
    expect(result.deleted).toEqual([]);
    expect(await dest.exists("stale.txt")).toBe(true);
  });

  test("an empty source with prune wipes the destination scope", async () => {
    const source = newFiles();
    const dest = newFiles();
    await dest.upload("a.txt", "a");
    await dest.upload("b.txt", "b");

    const result = await sync(source, dest, { prune: true });

    expect(result.uploaded).toEqual([]);
    expect(result.skipped).toEqual([]);
    expect(result.deleted).toEqual(["a.txt", "b.txt"]);
    expect(await dest.exists("a.txt")).toBe(false);
    expect(await dest.exists("b.txt")).toBe(false);
  });

  describe("from a source that lists one folder", () => {
    test.each([
      ["without a prefix", { prune: true }],
      ["with a prefix", { prefix: "photos/", prune: true }],
      ["in a dry run", { dryRun: true, prefix: "photos/", prune: true }],
    ])("prune refuses to delete nested keys %s", async (_name, options) => {
      const source = new Files({ adapter: oneFolder() });
      const dest = await mirrorOf(source);

      await expect(sync(source, dest, options)).rejects.toMatchObject({
        code: "Unsupported",
        message: expect.stringContaining('"photos/2024/b.jpg"'),
      });
      expect(await keysIn(dest)).toEqual(["photos/2024/b.jpg", "photos/a.jpg"]);
    });

    test("prune still trims the folder it listed", async () => {
      const source = new Files({ adapter: oneFolder() });
      const dest = newFiles();
      await source.upload("photos/a.jpg", "a");
      await dest.upload("photos/gone.jpg", "gone");

      const { deleted, uploaded } = await sync(source, dest, {
        prefix: "photos/",
        prune: true,
      });

      expect(uploaded).toEqual(["photos/a.jpg"]);
      expect(deleted).toEqual(["photos/gone.jpg"]);
    });

    test("prune can't judge any key when transformKey renames", async () => {
      const source = new Files({ adapter: oneFolder() });
      const dest = newFiles();
      await source.upload("photos/2024/b.jpg", "b");
      await dest.upload("b.jpg", "b");

      await expect(
        sync(source, dest, {
          prune: true,
          transformKey: (key) => key.slice(key.lastIndexOf("/") + 1),
        })
      ).rejects.toMatchObject({ code: "Unsupported" });
    });

    test("prune refuses when only a backend behind a plugin lists one folder", async () => {
      for (const plugin of [
        failover({ secondaries: [oneFolder()] }),
        tiering({ cold: oneFolder(), route: () => "hot" }),
      ]) {
        const source = new Files({
          adapter: fakeAdapter(),
          plugins: [plugin],
        });

        const dest = newFiles();
        // eslint-disable-next-line no-await-in-loop -- one plugin at a time
        await dest.upload("photos/2024/b.jpg", "b");
        // eslint-disable-next-line no-await-in-loop -- see above
        await expect(sync(source, dest, { prune: true })).rejects.toMatchObject(
          { code: "Unsupported" }
        );
      }
    });

    test("without prune, nested keys in the destination stay", async () => {
      const source = new Files({ adapter: oneFolder() });
      const dest = await mirrorOf(source);
      const { uploaded } = await sync(source, dest, { prefix: "photos/" });
      expect(uploaded).toEqual(["photos/new.jpg"]);
      expect(await dest.exists("photos/2024/b.jpg")).toBe(true);
    });
  });

  test("a throwing onProgress never fails a settled key or the prune", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("up.txt", "u");
    await dest.upload("stale.txt", "x");

    const result = await sync(source, dest, {
      onProgress: () => {
        throw new Error("ui bug");
      },
      prune: true,
    });

    expect(result).toEqual({
      deleted: ["stale.txt"],
      skipped: [],
      uploaded: ["up.txt"],
    });
    expect(await textOf(dest, "up.txt")).toBe("u");
    expect(await dest.exists("stale.txt")).toBe(false);
  });

  test("an async onProgress that rejects stays out of the run", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");

    const result = await sync(source, dest, {
      onProgress: async () => {
        await Bun.sleep(0);
        throw new Error("db down");
      },
    });

    // An unhandled rejection here would fail the test.
    await Bun.sleep(2);
    expect(result).toEqual({ skipped: [], uploaded: ["a.txt"] });
  });

  test("drops metadata for a destination without metadata support", async () => {
    const source = newFiles();

    const dest = new Files({
      adapter: withCapabilities(fakeAdapter(), { metadata: false }),
    });

    await source.upload("a.txt", "alpha", {
      contentType: "text/plain",
      metadata: { user: "1" },
    });

    const result = await sync(source, dest);

    expect(result).toEqual({ skipped: [], uploaded: ["a.txt"] });
    const a = await dest.download("a.txt");
    expect(await a.text()).toBe("alpha");
    expect(a.type).toBe("text/plain");
    expect(a.metadata).toBeUndefined();
  });

  test("an empty source and destination sync nothing", async () => {
    const result = await sync(newFiles(), newFiles());
    expect(result).toEqual({ skipped: [], uploaded: [] });
  });

  test("honors an explicit concurrency and page-size limit", async () => {
    const source = newFiles();
    const dest = newFiles();

    for (const key of ["a", "b", "c", "d", "e"]) {
      // eslint-disable-next-line no-await-in-loop -- seeds keys in order to assert deterministic sync ordering
      await source.upload(key, key);
    }

    const result = await sync(source, dest, { concurrency: 2, limit: 2 });

    expect(result.uploaded).toEqual(["a", "b", "c", "d", "e"]);
  });

  test("an already-aborted signal rejects the sync", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    const controller = new AbortController();
    controller.abort();

    await expect(
      sync(source, dest, { signal: controller.signal })
    ).rejects.toThrow();
    expect(await dest.exists("a.txt")).toBe(false);
  });

  test("an abort once the uploads settle skips the prune and reports the unpruned keys", async () => {
    const source = newFiles();
    const dest = newFiles();
    await source.upload("a.txt", "alpha");
    await dest.upload("stale-1", "x");
    await dest.upload("stale-2", "y");
    const controller = new AbortController();
    const events: SyncProgress[] = [];

    const result = await sync(source, dest, {
      onProgress: (event) => {
        events.push(event);

        // The last upload settles, then the caller cancels before the prune.
        if (event.status === "uploaded") {
          controller.abort(new Error("user cancelled"));
        }
      },
      prune: true,
      signal: controller.signal,
    });

    expect(result.uploaded).toEqual(["a.txt"]);
    expect(result.deleted).toEqual([]);
    expect(result.errors?.map((e) => e.key)).toEqual(["stale-1", "stale-2"]);
    expect(result.errors?.[0]?.error).toMatchObject({
      aborted: true,
      message: "Operation aborted: user cancelled",
    });
    expect(await dest.exists("stale-1")).toBe(true);
    expect(await dest.exists("stale-2")).toBe(true);
    // The unpruned keys still settle, so `done` reaches `total`.
    expect(events.map((e) => [e.done, e.key, e.status])).toEqual([
      [1, "a.txt", "uploaded"],
      [2, "stale-1", "failed"],
      [3, "stale-2", "failed"],
    ]);
  });

  test("an abort mid-prune stops before the next batch", async () => {
    const destAdapter = fakeAdapter();
    const controller = new AbortController();
    const batches: number[] = [];

    // SAFETY: the fake always implements the native batch.
    const nativeBatch = destAdapter.deleteMany as NonNullable<
      typeof destAdapter.deleteMany
    >;

    const dest = new Files({
      adapter: {
        ...destAdapter,
        deleteMany: (keys, opts) => {
          batches.push(keys.length);
          // The caller cancels while the first batch is in flight.
          controller.abort();

          return nativeBatch(keys, opts);
        },
      },
    });

    const stale = Array.from(
      { length: 150 },
      (_, index) => `stale-${String(index).padStart(3, "0")}`
    );

    await dest.upload(stale.map((key) => ({ body: key, key })));

    const result = await sync(newFiles(), dest, {
      prune: true,
      signal: controller.signal,
    });

    // One batch of 100 landed; the abort kept the other 50 in place.
    expect(batches).toEqual([100]);
    expect(result.deleted).toEqual(stale.slice(0, 100));
    expect(result.errors?.map((e) => e.key)).toEqual(stale.slice(100));
    expect(result.errors?.every((e) => e.error.aborted)).toBe(true);
    expect(await dest.exists("stale-149")).toBe(true);
    expect(await dest.exists("stale-000")).toBe(false);
  });

  test("a batched prune runs every batch and stops at the first failure under stopOnError", async () => {
    const keys = Array.from(
      { length: 150 },
      (_, index) => `k-${String(index).padStart(3, "0")}`
    );

    const { signal } = new AbortController();

    const dest = newFiles();
    await dest.upload(keys.map((key) => ({ body: key, key })));
    const all = await sync(newFiles(), dest, { prune: true, signal });
    expect(all.deleted).toEqual(keys);
    expect(all.errors).toBeUndefined();

    // `fail/x` sorts first, so the first batch fails on its first key and the
    // second batch never starts.
    const failing = newFiles();
    await failing.upload(
      ["fail/x", ...keys].map((key) => ({ body: key, key }))
    );

    const bailed = await sync(newFiles(), failing, {
      prune: true,
      signal,
      stopOnError: true,
    });

    expect(bailed.deleted).toEqual([]);
    expect(bailed.errors?.map((e) => e.key)).toEqual(["fail/x"]);
    expect(await failing.exists("k-149")).toBe(true);
  });

  test("a listing failure rejects the whole sync", async () => {
    const sourceAdapter = fakeAdapter();

    const source = new Files({
      adapter: {
        ...sourceAdapter,
        list: (): Promise<ListResult> =>
          Promise.reject(new FilesError("Provider", "list boom")),
      },
    });

    await expect(sync(source, newFiles())).rejects.toThrow("list boom");
  });
});
