/**
 * What every adapter promises, whatever it is built on: one set of checks run
 * against each backend in `backends.ts` through the public {@link Files} API.
 *
 * Put a check here when it follows from the documented contract rather than
 * from one provider. A bug found in one adapter usually exists in others, so
 * its regression test belongs here first and in `test/<slug>.test.ts` only when
 * the behaviour is that provider's own.
 *
 * Two rules keep the checks meaningful:
 *
 * - An adapter may refuse what its backend can't do (`Invalid` or
 *   `Unsupported`), but must never do something else instead. The key checks
 *   accept a refusal and then prove that no other object was touched.
 * - Options are checked against `files.capabilities`: declared support has to
 *   work, and undeclared support has to be refused before anything is written.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { Files, FilesError, sync } from "../../src/index.js";
import type { Body } from "../../src/index.js";
import { memory } from "../../src/memory/index.js";

export interface Backend {
  files: Files;
  /**
   * The keys in the store, for an adapter that can't list them all: its
   * `list()` reads one folder and doesn't name the folders below.
   */
  keys?: () => string[];
  dispose?: () => Promise<void> | void;
}

export interface ConformanceTarget {
  /** Opens a fresh, empty store for each test. */
  open: () => Promise<Backend> | Backend;
  /**
   * Checks this adapter is known to fail, by name, with the reason. Each runs
   * as `test.failing`, so it reports as soon as the adapter is fixed.
   */
  knownGaps?: Record<string, string>;
  /** Documented limits that would otherwise hide a check's other findings. */
  limits?: {
    /** `list()` reads one folder, so the suite walks the tree by delimiter. */
    listsOneFolder?: boolean;
    /** `head()` reports neither size nor type; only a download does. */
    noHeadDetails?: boolean;
    /** `list()` reports no sizes. */
    noListSizes?: boolean;
    /** An abort reaches the caller, but not the stream being uploaded. */
    noSourceCancel?: boolean;
  };
}

const encoder = new TextEncoder();
const EVERY_BYTE = Uint8Array.from({ length: 256 }, (_, i) => i);

const streamOf = (...chunks: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }

      controller.close();
    },
  });

const textOf = async (files: Files, key: string): Promise<string> => {
  const file = await files.download(key);

  return await file.text();
};

/** Every key, for an adapter whose `list()` reads one folder at a time. */
const walkFolders = async (files: Files, prefix = ""): Promise<string[]> => {
  const keys: string[] = [];
  const folders: string[] = [];
  let cursor: string | undefined;

  do {
    // oxlint-disable-next-line eslint/no-await-in-loop -- each page's cursor comes from the one before
    const page = await files.list({
      delimiter: "/",
      prefix,
      ...(cursor && { cursor }),
    });

    keys.push(...page.items.map((item) => item.key));
    folders.push(...(page.prefixes ?? []));
    ({ cursor } = page);
  } while (cursor);

  const nested = await Promise.all(
    folders.map((folder) => walkFolders(files, folder))
  );

  return [...keys, ...nested.flat()].toSorted();
};

const listKeys = async (files: Files, prefix?: string): Promise<string[]> => {
  const keys: string[] = [];

  for await (const item of files.listAll(
    prefix === undefined ? {} : { prefix }
  )) {
    keys.push(item.key);
  }

  return keys.toSorted();
};

/** The error `call` rejects with. Anything but a `FilesError` fails the test. */
const failureOf = async (call: Promise<unknown>): Promise<FilesError> => {
  let failure: unknown;

  try {
    await call;
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(FilesError);

  return failure as FilesError;
};

const settle = async (call: Promise<unknown>): Promise<void> => {
  await call.catch(() => null);
};

const REFUSALS = ["Invalid", "Unsupported"];

/**
 * Keys that some layer (a URL parser, a path join, a client library) tends to
 * rewrite, each with the object it would hit if that happened.
 */
const EASILY_CONFUSED: [key: string, neighbour: string][] = [
  ["/a.txt", "a.txt"],
  ["a//b.txt", "a/b.txt"],
  ["folder/", "folder"],
  [String.raw`a\b.txt`, "a/b.txt"],
  ["a%2Fb.txt", "a/b.txt"],
  ["a%20b.txt", "a b.txt"],
  ["a+b.txt", "a b.txt"],
  ["a?b.txt", "a"],
  ["a#b.txt", "a"],
  ["a.txt ", "a.txt"],
  ["a..txt", "a.txt"],
  ["a/./b.txt", "a/b.txt"],
  ["a/../b.txt", "b.txt"],
  ["../a.txt", "a.txt"],
];

/** Keys that are unusual but unambiguous, so every adapter has to take them. */
const PLAIN_KEYS = [
  ".hidden",
  "deep/er/and/deeper/file.txt",
  "no-extension",
  "with space.txt",
  "naïve-日本語-🎉.txt",
  "quote'and&amp.txt",
  "a=b,c;d@e!$(f)[g]{h}~.txt",
  "dir.with.dots/file.tar.gz",
];

/** Runs the checks every adapter has to pass against one backend. */
export const describeAdapter = (
  name: string,
  { open, knownGaps = {}, limits = {} }: ConformanceTarget
): void => {
  // oxlint-disable-next-line max-statements -- one flat list of checks reads better than nesting them by verb
  describe(`${name} conformance`, () => {
    let backend: Backend;
    let files: Files;
    const unused = new Set(Object.keys(knownGaps));
    const listed = limits.listsOneFolder ? walkFolders : listKeys;

    /** What is stored now, by listing it wherever the adapter can. */
    const keysOf = async (from: Files): Promise<string[]> =>
      backend.keys?.().toSorted() ?? (await listed(from));

    /** What `head()` should report, less what the backend never tells it. */
    const headDetails = (details: { contentType?: string; size?: number }) =>
      limits.noHeadDetails ? {} : details;

    beforeEach(async () => {
      backend = await open();
      ({ files } = backend);
    });

    afterEach(async () => {
      await backend.dispose?.();
    });

    const check = (title: string, run: () => Promise<void>): void => {
      const gap = knownGaps[title];
      unused.delete(title);

      if (gap === undefined) {
        test(title, run);
      } else {
        test.failing(`${title} (known gap: ${gap})`, run);
      }
    };

    // --- Bodies ---

    const bodies: [string, () => Body][] = [
      ["a string", () => "héllo"],
      ["bytes", () => encoder.encode("héllo")],
      [
        "a view into a larger buffer",
        () => encoder.encode("xxhélloxx").subarray(2, 8),
      ],
      ["an ArrayBuffer", () => encoder.encode("héllo").buffer],
      ["a Blob", () => new Blob(["héllo"])],
      ["a stream", () => streamOf("hé", "llo")],
    ];

    const uploadsBody = (body: () => Body) => async () => {
      const result = await files.upload("body.txt", body());
      expect(result).toMatchObject({ key: "body.txt", size: 6 });

      const file = await files.download("body.txt");
      expect(await file.text()).toBe("héllo");
      expect(file.size).toBe(6);
      expect(await files.head("body.txt")).toMatchObject({
        key: "body.txt",
        ...headDetails({ size: 6 }),
      });
    };

    for (const [kind, body] of bodies) {
      check(`uploads ${kind}`, uploadsBody(body));
    }

    check("keeps every byte value", async () => {
      await files.upload("all.bin", EVERY_BYTE);

      const buffered = await files.download("all.bin");
      expect(new Uint8Array(await buffered.arrayBuffer())).toEqual(EVERY_BYTE);

      const streamed = await files.download("all.bin", { as: "stream" });
      const bytes = await new Response(streamed.stream()).arrayBuffer();
      expect(new Uint8Array(bytes)).toEqual(EVERY_BYTE);
    });

    check("keeps a gzipped file gzipped", async () => {
      const gzipped = Bun.gzipSync(encoder.encode("archive"));
      await files.upload("a.gz", gzipped, { contentType: "application/gzip" });

      const file = await files.download("a.gz");
      expect(new Uint8Array(await file.arrayBuffer())).toEqual(gzipped);
      expect(await files.head("a.gz")).toMatchObject(
        headDetails({ size: gzipped.byteLength })
      );
    });

    check("stores, reads, and copies an empty file", async () => {
      expect(await files.upload("empty.txt", "")).toMatchObject({ size: 0 });
      await files.upload("empty-stream.txt", streamOf());
      await files.upload("copy.txt", "replaced");
      await files.copy("empty.txt", "copy.txt");

      for (const key of ["empty.txt", "empty-stream.txt", "copy.txt"]) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one file at a time
        const [text, info] = await Promise.all([
          textOf(files, key),
          files.head(key),
        ]);

        expect({ key, size: info.size, text }).toEqual({
          key,
          size: 0,
          text: "",
        });
      }

      const streamed = await files.download("empty.txt", { as: "stream" });
      expect(await new Response(streamed.stream()).text()).toBe("");
    });

    check("replaces the whole object on overwrite", async () => {
      await files.upload("a.json", '{"long":"first version"}', {
        contentType: "text/plain",
        ...(files.capabilities.metadata && { metadata: { stale: "yes" } }),
      });
      await files.upload("a.json", "{}", { contentType: "application/json" });

      const file = await files.download("a.json");
      expect(file.type).toStartWith("application/json");
      expect(await file.text()).toBe("{}");

      const info = await files.head("a.json");
      expect(info).toMatchObject(headDetails({ size: 2 }));
      expect(info.metadata?.stale).toBeUndefined();
    });

    // --- Missing objects ---

    check("reports a missing object as NotFound", async () => {
      const calls = [
        () => files.download("missing.txt"),
        () => files.head("missing.txt"),
        () => files.copy("missing.txt", "to.txt"),
        () => files.move("missing.txt", "to.txt"),
      ];

      for (const call of calls) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal checked at a time
        expect(await failureOf(call())).toMatchObject({ code: "NotFound" });
      }

      expect(await files.exists("missing.txt")).toBe(false);

      await files.delete("missing.txt");
    });

    check(
      "leaves the destination alone when the source is missing",
      async () => {
        await files.upload("to.txt", "keep");
        await failureOf(files.copy("missing.txt", "to.txt"));
        await failureOf(files.move("missing.txt", "to.txt"));
        expect(await textOf(files, "to.txt")).toBe("keep");
      }
    );

    check("doesn't treat a folder as an object", async () => {
      await files.upload("folder/a.txt", "keep");
      expect(await files.exists("folder")).toBe(false);
      expect(await failureOf(files.head("folder"))).toMatchObject({
        code: "NotFound",
      });
      expect(await failureOf(files.download("folder"))).toMatchObject({
        code: "NotFound",
      });
      await settle(files.delete("folder"));
      await settle(files.delete("folder/"));
      await settle(files.move("folder/", "elsewhere/"));
      await settle(files.move("folder", "elsewhere"));
      expect(await keysOf(files)).toEqual(["folder/a.txt"]);
    });

    // --- Keys ---

    const roundTrips = (key: string) => async () => {
      expect(await files.upload(key, "x")).toMatchObject({ key });
      expect(await textOf(files, key)).toBe("x");
      expect(await files.head(key)).toMatchObject({ key });
      expect(await files.exists(key)).toBe(true);
      expect(await keysOf(files)).toEqual([key]);

      await files.copy(key, `copy/${key}`);
      expect(await textOf(files, `copy/${key}`)).toBe("x");
      await files.delete(key);
      expect(await keysOf(files)).toEqual([`copy/${key}`]);
    };

    for (const key of PLAIN_KEYS) {
      check(`round-trips the key ${JSON.stringify(key)}`, roundTrips(key));
    }

    const staysApart = (key: string, neighbour: string) => async () => {
      await files.upload(neighbour, "keep");

      // Before the key exists, no call may find or change the neighbour.
      expect(await files.exists(key).catch(() => false)).toBe(false);
      await failureOf(files.download(key));
      await settle(files.delete(key));
      await settle(files.move(key, "moved.txt"));
      expect(await textOf(files, neighbour)).toBe("keep");

      try {
        await files.upload(key, "odd");
      } catch (error) {
        expect(REFUSALS).toContain((error as FilesError).code);
        expect(await keysOf(files)).toEqual([neighbour]);
        expect(await textOf(files, neighbour)).toBe("keep");

        return;
      }

      // Accepted, so it has to be an object of its own under that name.
      expect(await textOf(files, key)).toBe("odd");
      expect(await files.head(key)).toMatchObject({ key });
      expect(await keysOf(files)).toEqual([key, neighbour].toSorted());

      await files.delete(key);
      expect(await keysOf(files)).toEqual([neighbour]);
      expect(await textOf(files, neighbour)).toBe("keep");
    };

    for (const [key, neighbour] of EASILY_CONFUSED) {
      check(
        `never confuses ${JSON.stringify(key)} with ${JSON.stringify(neighbour)}`,
        staysApart(key, neighbour)
      );
    }

    // Alone, a URL parser or a path join takes these for the store's root.
    for (const key of [".", ".."]) {
      check(
        `never takes ${JSON.stringify(key)} for the store itself`,
        staysApart(key, "a.txt")
      );
    }

    // Where two spellings do name one object, a move between them is a move
    // onto itself, and must not delete it.
    const survivesMove = (key: string, neighbour: string) => async () => {
      await files.upload(neighbour, "keep");
      await settle(files.copy(neighbour, key));
      await settle(files.move(neighbour, key));

      const [survivor] = await keysOf(files);
      expect(survivor).toBeDefined();
      expect(await textOf(files, survivor ?? "")).toBe("keep");
    };

    for (const [key, neighbour] of EASILY_CONFUSED) {
      check(
        `never loses ${JSON.stringify(neighbour)} by moving it to ${JSON.stringify(key)}`,
        survivesMove(key, neighbour)
      );
    }

    // --- Copy and move ---

    check("copies the body and its type, leaving the source", async () => {
      await files.upload("from.json", "{}", {
        contentType: "application/json",
        ...(files.capabilities.metadata && { metadata: { owner: "me" } }),
      });
      await files.upload("to.json", "a longer body to replace");
      await files.copy("from.json", "to.json");
      await files.upload("from.json", "changed");

      const copy = await files.download("to.json");
      expect(await copy.text()).toBe("{}");
      expect(copy.type).toStartWith("application/json");

      if (files.capabilities.metadata) {
        expect(copy.metadata).toEqual({ owner: "me" });
      }

      expect(await textOf(files, "from.json")).toBe("changed");
    });

    check("moves an object over an existing one", async () => {
      await files.upload("from.txt", "new");
      await files.upload("dir/to.txt", "old");
      await files.move("from.txt", "dir/to.txt");
      expect(await keysOf(files)).toEqual(["dir/to.txt"]);
      expect(await textOf(files, "dir/to.txt")).toBe("new");
    });

    check("never loses an object copied or moved onto itself", async () => {
      await files.upload("same.txt", "keep");
      await settle(files.copy("same.txt", "same.txt"));
      expect(await textOf(files, "same.txt")).toBe("keep");
      await settle(files.move("same.txt", "same.txt"));
      expect(await textOf(files, "same.txt")).toBe("keep");
    });

    // --- Listing ---

    const seed = async (keys: string[]): Promise<void> => {
      for (const key of keys) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- seeded in order, so a failure names its key
        await files.upload(key, key);
      }
    };

    check("lists by key prefix, not by folder", async () => {
      await seed(["do", "docs/a.txt", "docs/b/c.txt", "dog.txt", "z.txt"]);
      expect(await listed(files, "do")).toEqual([
        "do",
        "docs/a.txt",
        "docs/b/c.txt",
        "dog.txt",
      ]);
      expect(await listed(files, "docs/")).toEqual([
        "docs/a.txt",
        "docs/b/c.txt",
      ]);
      expect(await listed(files, "nothing/here/")).toEqual([]);
    });

    check("lists each object's size", async () => {
      await seed(["docs/a.txt"]);
      const { items } = await files.list({ prefix: "docs/a" });
      expect(items).toMatchObject([
        { key: "docs/a.txt", ...(!limits.noListSizes && { size: 10 }) },
      ]);
    });

    check("pages through a listing without gaps or repeats", async () => {
      const keys = ["a.txt", "b/1.txt", "b/2.txt", "b/c/3.txt", "d.txt"];
      await seed(keys);

      const seen: string[] = [];
      let cursor: string | undefined;
      let pages = 0;

      do {
        // oxlint-disable-next-line eslint/no-await-in-loop -- each page's cursor comes from the one before
        const page = await files.list({ limit: 2, ...(cursor && { cursor }) });
        expect(page.items.length).toBeLessThanOrEqual(2);
        seen.push(...page.items.map((item) => item.key));
        ({ cursor } = page);
        pages += 1;
      } while (cursor && pages < 20);

      expect(cursor).toBeUndefined();
      expect(seen.toSorted()).toEqual(keys);
    });

    // An adapter whose `list()` leaves out subfolders has to say so with
    // `noteOneFolderListing`, or a prune takes the keys in them for deleted.
    check("never has a pruning sync delete a key it still holds", async () => {
      const keys = ["docs/a.txt", "docs/b/c.txt"];
      const mirror = new Files({ adapter: memory() });
      await seed(keys);
      await Promise.all(keys.map((key) => mirror.upload(key, key)));

      try {
        await sync(files, mirror, {
          compare: "size",
          prefix: "docs/",
          prune: true,
        });
      } catch (error) {
        expect(error).toMatchObject({ code: "Unsupported" });
      }

      expect(await listKeys(mirror)).toEqual(keys);
    });

    check("groups by delimiter, or refuses one", async () => {
      await seed(["a.txt", "b/1.txt", "b/c/2.txt", "d/3.txt"]);

      if (!files.capabilities.delimiter) {
        expect(await failureOf(files.list({ delimiter: "/" }))).toMatchObject({
          code: "Unsupported",
        });

        return;
      }

      const root = await files.list({ delimiter: "/" });
      expect(root.items.map((item) => item.key)).toEqual(["a.txt"]);
      expect(root.prefixes?.toSorted()).toEqual(["b/", "d/"]);

      const nested = await files.list({ delimiter: "/", prefix: "b/" });
      expect(nested.items.map((item) => item.key)).toEqual(["b/1.txt"]);
      expect(nested.prefixes).toEqual(["b/c/"]);
    });

    // --- Options ---

    check("reads byte ranges, or refuses them", async () => {
      await files.upload("digits.txt", "0123456789");

      if (!files.capabilities.rangeRead) {
        expect(
          await failureOf(
            files.download("digits.txt", { range: { end: 4, start: 2 } })
          )
        ).toMatchObject({ code: "Unsupported" });

        return;
      }

      const ranges: [{ start: number; end?: number }, string][] = [
        [{ end: 4, start: 2 }, "234"],
        [{ end: 0, start: 0 }, "0"],
        [{ start: 7 }, "789"],
        [{ end: 100, start: 8 }, "89"],
      ];

      for (const [range, expected] of ranges) {
        for (const as of ["buffer", "stream"] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one read at a time, so a failure names its range
          const file = await files.download("digits.txt", {
            range,
            ...(as === "stream" && { as }),
          });

          expect(file.size).toBe(expected.length);
          // oxlint-disable-next-line eslint/no-await-in-loop -- see above
          expect(await file.text()).toBe(expected);
        }
      }
    });

    check("refuses a range that starts past the end", async () => {
      if (!files.capabilities.rangeRead) {
        return;
      }

      await files.upload("digits.txt", "0123456789");
      await files.upload("empty.txt", "");

      const ranges = [
        ["digits.txt", { start: 10 }],
        ["digits.txt", { end: 60, start: 50 }],
        ["empty.txt", { start: 0 }],
      ] as const;

      for (const [key, range] of ranges) {
        for (const as of ["blob", "stream"] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one read at a time, so a failure names its range
          const error = await failureOf(files.download(key, { as, range }));
          expect(error).toMatchObject({ code: "Invalid" });
        }
      }

      expect(await textOf(files, "digits.txt")).toBe("0123456789");
    });

    check("stores the content type exactly as given", async () => {
      // The extensions match, for the adapters that infer the type from them.
      const types = [
        ["a.json", "application/json"],
        ["a.html", "text/html"],
        ["a.png", "image/png"],
      ] as const;

      for (const [key, contentType] of types) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one type at a time, so a failure names it
        await files.upload(key, "x", { contentType });
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        expect(await files.head(key)).toMatchObject(
          headDetails({ contentType })
        );
        // oxlint-disable-next-line eslint/no-await-in-loop -- see above
        const file = await files.download(key);
        expect(file.type).toBe(contentType);
      }
    });

    check("stores metadata, or refuses it", async () => {
      const upload = files.upload("meta.txt", "x", {
        metadata: { author: "someone" },
      });

      if (!files.capabilities.metadata) {
        expect(await failureOf(upload)).toMatchObject({ code: "Unsupported" });
        expect(await files.exists("meta.txt")).toBe(false);

        return;
      }

      await upload;
      const file = await files.download("meta.txt");
      expect(file.metadata).toEqual({ author: "someone" });
      expect(await files.head("meta.txt")).toMatchObject({
        metadata: { author: "someone" },
      });
    });

    check("accepts a cache header, or refuses it", async () => {
      const upload = files.upload("cached.txt", "x", {
        cacheControl: "max-age=60",
      });

      if (files.capabilities.cacheControl) {
        await upload;
        expect(await files.exists("cached.txt")).toBe(true);
      } else {
        expect(await failureOf(upload)).toMatchObject({ code: "Unsupported" });
        expect(await files.exists("cached.txt")).toBe(false);
      }
    });

    // --- Interruption ---

    check("does nothing once its signal has aborted", async () => {
      await files.upload("a.txt", "keep");
      const signal = AbortSignal.abort();

      const calls = [
        () => files.upload("a.txt", "changed", { signal }),
        () => files.upload("new.txt", "new", { signal }),
        () => files.delete("a.txt", { signal }),
        () => files.move("a.txt", "b.txt", { signal }),
        () => files.copy("a.txt", "b.txt", { signal }),
        () => files.download("a.txt", { signal }),
        () => files.list({ signal }),
      ];

      for (const call of calls) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal checked at a time
        expect(await failureOf(call())).toMatchObject({ aborted: true });
      }

      expect(await keysOf(files)).toEqual(["a.txt"]);
      expect(await textOf(files, "a.txt")).toBe("keep");
    });

    check("stops an upload that is aborted midway", async () => {
      const controller = new AbortController();
      const cancelled = Promise.withResolvers<string>();

      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled.resolve("cancelled");
        },
        // Sends one chunk, then stalls until the abort.
        start(stream) {
          stream.enqueue(encoder.encode("partial"));
          setTimeout(() => controller.abort(), 5);
        },
      });

      expect(
        await failureOf(
          files.upload("a.txt", body, { signal: controller.signal })
        )
      ).toMatchObject({ aborted: true });

      // Whatever feeds the stream has to hear about it, or it stays open.
      if (!limits.noSourceCancel) {
        expect(
          await Promise.race([
            cancelled.promise,
            Bun.sleep(500).then(() => "left open"),
          ])
        ).toBe("cancelled");
      }

      // The connection has to be usable again.
      await files.upload("b.txt", "after");
      expect(await textOf(files, "b.txt")).toBe("after");
    });

    check("fails an upload whose source stream breaks", async () => {
      let sent = false;

      const body = new ReadableStream<Uint8Array>({
        pull(stream) {
          if (sent) {
            stream.error(new Error("source broke"));
          } else {
            sent = true;
            stream.enqueue(encoder.encode("partial"));
          }
        },
      });

      await failureOf(files.upload("a.txt", body));
      await files.upload("b.txt", "after");
      expect(await textOf(files, "b.txt")).toBe("after");
    });

    check("survives a download that is dropped halfway", async () => {
      await files.upload("a.txt", "x".repeat(200_000));
      const file = await files.download("a.txt", { as: "stream" });
      const reader = file.stream().getReader();
      await reader.read();
      await reader.cancel();
      await files.upload("b.txt", "after");
      expect(await textOf(files, "b.txt")).toBe("after");
    });

    // A client that passes its response on to a stream that has gone throws
    // where only the process hears it, which fails this test from outside it.
    check("survives a download that is dropped before it arrives", async () => {
      await files.upload("a.txt", "x".repeat(200_000));
      const file = await files.download("a.txt", { as: "stream" });
      const reader = file.stream().getReader();
      const reading = reader.read();
      // Long enough to send the request, but not to get an answer.
      await Bun.sleep(0);
      await reader.cancel();
      await reading;
      await Bun.sleep(20);
      await files.upload("b.txt", "after");
      expect(await textOf(files, "b.txt")).toBe("after");
    });

    // --- Concurrency ---

    // On Node, a client that shares its connections can lose them all with one.
    check("keeps a download going when another is dropped", async () => {
      await files.upload("a.txt", "x".repeat(500_000));

      const read = async () => {
        const file = await files.download("a.txt", { as: "stream" });

        return file.stream().getReader();
      };

      const [dropped, kept] = await Promise.all([read(), read()]);
      const [, first] = await Promise.all([dropped.read(), kept.read()]);
      await dropped.cancel();
      let size = first.value?.byteLength ?? 0;

      for (;;) {
        // eslint-disable-next-line no-await-in-loop -- one reader, in order
        const { done, value } = await kept.read();

        if (done) {
          break;
        }

        size += value.byteLength;
      }

      expect(size).toBe(500_000);
    });

    check("keeps concurrent uploads apart", async () => {
      const keys = Array.from({ length: 12 }, (_, i) => `many/${i}.txt`);
      await Promise.all(keys.map((key) => files.upload(key, `body of ${key}`)));
      expect(await keysOf(files)).toEqual(keys.toSorted());
      expect(await Promise.all(keys.map((key) => textOf(files, key)))).toEqual(
        keys.map((key) => `body of ${key}`)
      );
    });

    check("never mixes two uploads to one key", async () => {
      const versions = ["first".repeat(4000), "second".repeat(9000)];
      await Promise.all(versions.map((body) => files.upload("a.txt", body)));

      const text = await textOf(files, "a.txt");
      expect(versions).toContain(text);
      expect(await files.head("a.txt")).toMatchObject(
        headDetails({ size: text.length })
      );
    });

    check("leaves a whole object or none when a delete races", async () => {
      await files.upload("a.json", "{}", { contentType: "application/json" });
      await Promise.all([
        files.upload("a.json", '{"a":1}', { contentType: "application/json" }),
        files.delete("a.json"),
      ]);

      if (await files.exists("a.json")) {
        const file = await files.download("a.json");
        expect(await file.text()).toBe('{"a":1}');
        expect(file.type).toStartWith("application/json");
      } else {
        expect(await keysOf(files)).toEqual([]);
      }
    });

    // --- Bulk ---

    check("reports each key of a bulk call", async () => {
      await seed(["a.txt", "b.txt", "c.txt"]);

      const found = await files.exists(["a.txt", "missing.txt"]);
      expect(found.existing).toEqual(["a.txt"]);
      expect(found.missing).toEqual(["missing.txt"]);

      const read = await files.download(["a.txt", "missing.txt", "c.txt"]);
      expect(read.results.map((file) => file.key)).toEqual(["a.txt", "c.txt"]);
      expect(read.errors).toMatchObject([
        { error: { code: "NotFound" }, key: "missing.txt" },
      ]);

      const removed = await files.delete(["a.txt", "missing.txt", "b.txt"]);
      expect(removed.results.toSorted()).toEqual([
        "a.txt",
        "b.txt",
        "missing.txt",
      ]);
      expect(await keysOf(files)).toEqual(["c.txt"]);
    });

    check("bulk-deletes only the objects it names", async () => {
      await seed(["a.txt", "b.txt"]);
      const removed = await files.delete(["a.txt", "x/../b.txt"]);
      expect(removed.results).toContain("a.txt");
      expect(await keysOf(files)).toEqual(["b.txt"]);
    });

    test("every known gap names a real check", () => {
      expect([...unused]).toEqual([]);
    });
  });
};
