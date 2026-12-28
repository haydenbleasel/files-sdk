import { describe, expect, test } from "bun:test";

import { createFiles, createStoredFile, FilesError } from "../src/index.js";
import type {
  ConditionalFilesOperation,
  Files,
  PluginNext,
} from "../src/index.js";
import { bufferedReads } from "../src/internal/stored-file.js";
import { memory } from "../src/memory/index.js";
import { usage } from "../src/usage/index.js";

const bytes = (data: string): Uint8Array => new TextEncoder().encode(data);

const metered = () =>
  createFiles({
    adapter: memory(),
    plugins: [usage()],
  });

describe("usage", () => {
  test("counts an operation and the bytes uploaded", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));

    const stats = files.usage();
    expect(stats.operations).toBe(1);
    expect(stats.operationsByKind.upload).toBe(1);
    expect(stats.bytesUp).toBe(5);
    expect(stats.bytesDown).toBe(0);
  });

  test("meters download bytes read via text()", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const file = await files.download("a.txt");
    expect(await file.text()).toBe("hello");

    const stats = files.usage();
    expect(stats.operations).toBe(2);
    expect(stats.operationsByKind.download).toBe(1);
    expect(stats.bytesDown).toBe(5);
  });

  test("meters text() when the adapter doesn't report a size", async () => {
    const inner = memory();

    const files = createFiles({
      adapter: {
        ...inner,
        download: async (key, opts) => {
          const file = await inner.download(key, opts);

          return createStoredFile(
            { contentType: "text/plain", key, size: 0 },
            { factory: () => file.stream(), kind: "stream" }
          );
        },
      },
      plugins: [usage()],
    });

    await files.upload("a.txt", bytes("héllo"));
    const file = await files.download("a.txt");
    expect(await file.text()).toBe("héllo");
    expect(files.usage().bytesDown).toBe(6);
  });

  test("meters download bytes read via arrayBuffer()", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello world"));
    const file = await files.download("a.txt");
    const buffer = await file.arrayBuffer();
    expect(buffer.byteLength).toBe(11);
    expect(files.usage().bytesDown).toBe(11);
  });

  test("meters download bytes read via blob()", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello world"));
    const file = await files.download("a.txt");
    const blob = await file.blob();
    expect(blob.size).toBe(11);
    expect(files.usage().bytesDown).toBe(11);
  });

  test("meters download bytes read via stream() chunk by chunk", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("streamed"));
    const file = await files.download("a.txt");
    expect(await new Response(file.stream()).text()).toBe("streamed");
    expect(files.usage().bytesDown).toBe(8);
  });

  test("an unread body costs no bandwidth", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    // download, but never read the body
    await files.download("a.txt");

    const stats = files.usage();
    expect(stats.operations).toBe(2);
    expect(stats.operationsByKind.download).toBe(1);
    expect(stats.bytesDown).toBe(0);
  });

  test("counts a body only once across repeated reads", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const file = await files.download("a.txt");
    await file.arrayBuffer();
    // a second read is served from cache, so it adds nothing
    await file.text();
    expect(files.usage().bytesDown).toBe(5);
  });

  test("a repeatable stream() read twice still counts once", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    // The memory adapter returns a buffer-backed file, whose stream() is
    // repeatable — only the first stream to move bytes may claim the count.
    const file = await files.download("a.txt");
    expect(await new Response(file.stream()).text()).toBe("hello");
    expect(await new Response(file.stream()).text()).toBe("hello");
    expect(files.usage().bytesDown).toBe(5);
  });

  test("an opened-but-unread stream doesn't suppress a buffered read's count", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const file = await files.download("a.txt");
    // Open a stream but never pull from it…
    file.stream();
    // …the text() read is what actually moved the bytes.
    expect(await file.text()).toBe("hello");
    expect(files.usage().bytesDown).toBe(5);
  });

  test("a stream read after a buffered read adds nothing", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const file = await files.download("a.txt");
    expect(await file.text()).toBe("hello");
    expect(await new Response(file.stream()).text()).toBe("hello");
    expect(files.usage().bytesDown).toBe(5);
  });

  test("signalled reads through the meter count the body once", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const reads = bufferedReads(await files.download("a.txt"));
    const { signal } = new AbortController();
    expect(await reads.text(signal)).toBe("hello");
    const buffer = await reads.arrayBuffer(signal);
    expect(buffer.byteLength).toBe(5);
    const blob = await reads.blob(signal);
    expect(blob.size).toBe(5);
    expect(files.usage().bytesDown).toBe(5);
  });

  test("aborting a signalled read through the meter cancels the body", async () => {
    const cancelled: unknown[] = [];
    const base = memory();

    const files = createFiles({
      adapter: {
        ...base,
        download: (key) =>
          Promise.resolve(
            createStoredFile(
              { contentType: "text/plain", key, size: 5 },
              {
                factory: () =>
                  new ReadableStream<Uint8Array>({
                    cancel: (reason) => {
                      cancelled.push(reason);
                    },
                    pull: () => Promise.withResolvers<undefined>().promise,
                  }),
                kind: "stream",
              }
            )
          ),
      },
      plugins: [usage()],
    });

    const controller = new AbortController();

    const pending = bufferedReads(await files.download("a.txt")).text(
      controller.signal
    );

    controller.abort("stop");
    await expect(pending).rejects.toMatchObject({ aborted: true });
    expect(cancelled).toEqual(["stop"]);
    expect(files.usage().bytesDown).toBe(0);
  });

  test("counts head() as metadata only, moving no bytes", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    const file = await files.head("a.txt");
    expect(file.size).toBe(5);
    expect("text" in file).toBe(false);

    const stats = files.usage();
    expect(stats.operationsByKind.head).toBe(1);
    expect(stats.bytesDown).toBe(0);
  });

  test("counts non-body verbs without moving bytes", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("data"));
    await files.exists("a.txt");
    await files.copy("a.txt", "b.txt");
    await files.url("a.txt");
    await files.list();
    await files.delete("b.txt");

    const stats = files.usage();
    expect(stats.operationsByKind).toMatchObject({
      copy: 1,
      delete: 1,
      exists: 1,
      list: 1,
      upload: 1,
      url: 1,
    });
    expect(stats.operations).toBe(6);
    expect(stats.bytesDown).toBe(0);
  });

  test("does not count an operation that throws", async () => {
    const files = metered();
    await expect(files.download("missing.txt")).rejects.toThrow();
    expect(files.usage().operations).toBe(0);
  });

  test("buckets usage by group and aggregates across them", async () => {
    const files = createFiles({
      adapter: memory(),
      plugins: [
        usage({
          group: (op) =>
            "key" in op ? (op.key.split("/")[0] ?? "shared") : "shared",
        }),
      ],
    });

    await files.upload("alice/a.txt", bytes("aa"));
    await files.upload("bob/b.txt", bytes("bbbb"));
    const aliceFile = await files.download("alice/a.txt");
    await aliceFile.text();

    const byGroup = files.usageByGroup();
    expect(byGroup.alice?.bytesUp).toBe(2);
    expect(byGroup.alice?.bytesDown).toBe(2);
    expect(byGroup.bob?.bytesUp).toBe(4);

    const total = files.usage();
    expect(total.bytesUp).toBe(6);
    expect(total.operations).toBe(3);
  });

  test("resetUsage clears every counter", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));
    files.resetUsage();

    expect(files.usage().operations).toBe(0);
    expect(files.usageByGroup()).toEqual({});
  });

  test("counts each item of a bulk upload", async () => {
    const files = metered();
    await files.upload([
      { body: bytes("one"), key: "a.txt" },
      { body: bytes("three"), key: "b.txt" },
    ]);

    const stats = files.usage();
    expect(stats.operationsByKind.upload).toBe(2);
    expect(stats.bytesUp).toBe(8);
  });

  test("a snapshot does not alias the running totals", async () => {
    const files = metered();
    await files.upload("a.txt", bytes("hello"));

    const snap = files.usage();
    snap.operations = 999;
    snap.operationsByKind.upload = 999;
    expect(files.usage().operations).toBe(1);
    expect(files.usage().operationsByKind.upload).toBe(1);
  });

  test("counts successful conditional calls and excludes terminal errors", async () => {
    const plugin = usage();
    const { wrap } = plugin;
    const { extend } = plugin;

    if (!(wrap && extend)) {
      throw new Error("usage plugin surface missing");
    }

    const stats = extend({} as Files);

    const create: Extract<
      ConditionalFilesOperation,
      { kind: "upload"; mode: "create" }
    > = {
      body: bytes("hello"),
      key: "a.txt",
      kind: "upload",
      mode: "create",
    };

    await wrap(create, (() =>
      Promise.resolve({
        contentType: "text/plain",
        etag: "etag-1",
        key: "a.txt",
        size: 5,
      })) as PluginNext);

    const exact: Extract<ConditionalFilesOperation, { kind: "download" }> = {
      etag: "etag-1",
      key: "a.txt",
      kind: "download",
      mode: "exact",
    };

    const downloaded = await wrap(exact, (() =>
      Promise.resolve(
        createStoredFile(
          { contentType: "text/plain", etag: "etag-1", key: "a.txt", size: 5 },
          { data: bytes("hello"), kind: "buffer" }
        )
      )) as PluginNext);

    expect(await downloaded.text()).toBe("hello");

    const deletion: Extract<ConditionalFilesOperation, { kind: "delete" }> = {
      etag: "stale-etag",
      key: "a.txt",
      kind: "delete",
      mode: "match",
    };

    await wrap(deletion, (() =>
      Promise.reject(
        new FilesError("Conflict", "stale ETag")
      )) as PluginNext).catch(() => {});

    expect(stats.usage()).toMatchObject({
      bytesDown: 5,
      bytesUp: 5,
      operations: 2,
      operationsByKind: { delete: 0, download: 1, upload: 1 },
    });
  });
});

test("usageByGroup() keeps a group named __proto__", async () => {
  const files = createFiles({
    adapter: memory(),
    plugins: [usage({ group: (op) => ("key" in op ? op.key : "other") })],
  });

  await files.upload("__proto__", "x");
  await files.upload("b", "x");
  expect(Object.keys(files.usageByGroup()).toSorted()).toEqual([
    "__proto__",
    "b",
  ]);
});
