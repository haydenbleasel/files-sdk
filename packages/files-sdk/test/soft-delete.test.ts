import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { fs } from "../src/fs/index.js";
import { createFiles, FilesError } from "../src/index.js";
import type {
  FilesOperation,
  Adapter,
  ConditionalFilesOperation,
  Files,
  ListOptions,
  ListResult,
  PluginNext,
} from "../src/index.js";
import { softDelete } from "../src/soft-delete/index.js";
import type { SoftDeleteOptions } from "../src/soft-delete/index.js";
import { fakeAdapter } from "./fake-adapter.js";

/** An adapter advertising every native conditional primitive. */
const conditionalAdapter = (): Adapter => ({
  ...fakeAdapter(),
  conditional: {
    copy: {
      atomicSourceDestination: true,
      destinationCreate: true,
      destinationReplace: true,
      run: () => Promise.resolve(),
      sourceEtag: true,
    },
    create: () => Promise.reject(new Error("unused")),
    delete: () => Promise.resolve(),
    exactRead: () => Promise.reject(new Error("unused")),
    replace: () => Promise.reject(new Error("unused")),
  },
});

const withSoftDelete = (
  options: SoftDeleteOptions = {},
  adapter: Adapter = fakeAdapter()
) => createFiles({ adapter, plugins: [softDelete(options)] });

const bodyOf = (files: Files, key: string): Promise<string> =>
  files.download(key).then((file) => file.text());

// An adapter that returns at most one item per list page, to exercise the
// cursor loop in trashed() / purge() and the list-hiding cursor spread without
// seeding 1000+ objects.
const pagedAdapter = (): Adapter => {
  const inner = fakeAdapter();

  return {
    ...inner,
    list(opts?: ListOptions): Promise<ListResult> {
      return inner.list({ ...opts, limit: 1 });
    },
  };
};

describe("soft-delete plugin — delete moves to trash", () => {
  test("relocates the object instead of destroying it", async () => {
    const files = withSoftDelete();
    await files.upload("notes.txt", "hi");
    await files.delete("notes.txt");

    expect(await files.exists("notes.txt")).toBe(false);
    expect(await files.exists(".trash/notes.txt")).toBe(true);
    expect(await bodyOf(files, ".trash/notes.txt")).toBe("hi");
  });

  test("trashed({ prefix }) lists only what was deleted from under it", async () => {
    const listed: (string | undefined)[] = [];
    const base = fakeAdapter();

    const files = createFiles({
      adapter: {
        ...base,
        list: (opts) => {
          listed.push(opts?.prefix);

          return base.list(opts);
        },
      },
      plugins: [softDelete()],
    });

    for (const key of ["users/1/a.txt", "users/2/b.txt", "users/1/c.txt"]) {
      // eslint-disable-next-line no-await-in-loop -- seed in order
      await files.upload(key, key);
      // eslint-disable-next-line no-await-in-loop -- seed in order
      await files.delete(key);
    }

    listed.length = 0;
    const mine = await files.trashed({ prefix: "users/1/" });
    expect(mine.map((t) => t.key).toSorted()).toEqual([
      "users/1/a.txt",
      "users/1/c.txt",
    ]);
    expect(mine[0]?.trashKey.startsWith(".trash/users/1/")).toBe(true);
    expect(listed).toEqual([".trash/users/1/"]);
    expect(await files.trashed({})).toHaveLength(3);
  });

  test("deleting a missing key is a no-op, like a plain delete", async () => {
    const files = withSoftDelete();
    await expect(files.delete("ghost.txt")).resolves.toBeUndefined();
    expect(await files.trashed()).toEqual([]);
  });

  test("re-deleting a key replaces its trashed copy (latest wins)", async () => {
    const files = withSoftDelete();
    await files.upload("k.txt", "first");
    await files.delete("k.txt");
    await files.upload("k.txt", "second");
    await files.delete("k.txt");

    const trashed = await files.trashed();
    expect(trashed).toHaveLength(1);
    expect(await bodyOf(files, ".trash/k.txt")).toBe("second");
  });

  test("a delete of a trash key is a real delete", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "x");
    // Soft-deletes to .trash/a.txt, then hard-deletes inside the trash.
    await files.delete("a.txt");
    await files.delete(".trash/a.txt");

    expect(await files.exists(".trash/a.txt")).toBe(false);
    expect(await files.trashed()).toEqual([]);
  });

  test("a delete of the trash root itself passes through", async () => {
    const files = withSoftDelete();
    // Exercises the `key === trashDir` exact-match guard.
    await expect(files.delete(".trash")).resolves.toBeUndefined();
  });
});

describe("soft-delete plugin — restore", () => {
  test("brings a deleted object back to its original key", async () => {
    const files = withSoftDelete();
    await files.upload("notes.txt", "hi");
    await files.delete("notes.txt");

    const restored = await files.restoreTrashed("notes.txt");
    expect(restored.key).toBe("notes.txt");
    expect(await bodyOf(files, "notes.txt")).toBe("hi");
    // Restoring removes it from the trash.
    expect(await files.exists(".trash/notes.txt")).toBe(false);
  });

  test("overwrites a live key re-created after the delete", async () => {
    const files = withSoftDelete();
    await files.upload("k.txt", "old");
    await files.delete("k.txt");
    await files.upload("k.txt", "new");

    await files.restoreTrashed("k.txt");
    expect(await bodyOf(files, "k.txt")).toBe("old");
  });

  test("throws when nothing is trashed for the key", async () => {
    const files = withSoftDelete();
    await expect(files.restoreTrashed("never.txt")).rejects.toThrow(
      /nothing trashed for "never\.txt"/u
    );
  });
});

describe("soft-delete plugin — purge", () => {
  test("permanently deletes one trashed object", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "x");
    await files.delete("a.txt");

    await files.purge("a.txt");
    expect(await files.exists(".trash/a.txt")).toBe(false);
    expect(await files.trashed()).toEqual([]);
  });

  test("purging a key with nothing trashed is a no-op", async () => {
    const files = withSoftDelete();
    await expect(files.purge("ghost.txt")).resolves.toBeUndefined();
  });

  test("empties the entire trash when no key is given", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    await files.delete("a.txt");
    await files.delete("b.txt");
    expect(await files.trashed()).toHaveLength(2);

    await files.purge();
    expect(await files.trashed()).toEqual([]);
  });

  test("emptying an already-empty trash is a no-op", async () => {
    const files = withSoftDelete();
    await expect(files.purge()).resolves.toBeUndefined();
  });

  test("a whole-trash purge surfaces a per-key delete failure", async () => {
    const inner = fakeAdapter();

    const flaky: Adapter = {
      ...inner,
      delete(key, opts) {
        if (key === ".trash/b.txt") {
          return Promise.reject(new Error("boom: provider down"));
        }

        return inner.delete(key, opts);
      },
    };

    const files = createFiles({ adapter: flaky, plugins: [softDelete()] });
    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");
    await files.delete("a.txt");
    await files.delete("b.txt");

    // The bulk delete collects failures instead of throwing; purge() must not
    // swallow them and resolve while the key is still in the trash.
    const err = await files.purge().catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).message).toMatch(
      /purge failed for 1 of 2 .*"\.trash\/b\.txt": boom/u
    );
    expect((err as FilesError).cause).toBeInstanceOf(FilesError);
    // Everything deletable was still removed; only the failed key remains.
    const remaining = await files.trashed();
    expect(remaining.map((t) => t.key)).toEqual(["b.txt"]);
  });
});

/** A fake whose delete of a missing key throws, as GCS and Firebase do. */
const strict = (vanish?: string): Adapter => {
  const inner = fakeAdapter();

  return {
    ...inner,
    delete(key, opts) {
      if (key === vanish) {
        // Purged by someone else between the listing and the delete.
        inner.raw.delete(key);
      }

      return inner.has(key)
        ? inner.delete(key, opts)
        : Promise.reject(new FilesError("NotFound", `missing: ${key}`));
    },
  };
};

const tempRoot = (): string => mkdtempSync(path.join(tmpdir(), "files-trash-"));

/** A store that refuses every trash move with a `Conflict`. */
const conflicting = (exists?: Adapter["exists"]): Adapter => {
  const inner = fakeAdapter();

  return {
    ...inner,
    copy: () =>
      Promise.reject(new FilesError("Conflict", "EISDIR: is a directory")),
    ...(exists && { exists }),
  };
};

/** The original keys of everything currently trashed. */
const trashedKeys = async (files: {
  trashed: () => Promise<{ key: string }[]>;
}): Promise<string[]> => {
  const entries = await files.trashed();

  return entries.map((entry) => entry.key);
};

describe("soft-delete plugin — purge over a delete that throws NotFound", () => {
  test("purging a key with nothing trashed is still a no-op", async () => {
    const files = withSoftDelete({}, strict());
    await expect(files.purge("ghost.txt")).resolves.toBeUndefined();
  });

  test("a single-key purge still surfaces any other failure", async () => {
    const files = withSoftDelete(
      {},
      {
        ...fakeAdapter(),
        delete: () => Promise.reject(new FilesError("Unauthorized", "denied")),
      }
    );

    await expect(files.purge("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("a whole-trash purge ignores an object that's already gone", async () => {
    const files = withSoftDelete({}, strict(".trash/b.txt"));
    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");
    await files.delete("a.txt");
    await files.delete("b.txt");
    await expect(files.purge()).resolves.toBeUndefined();
    expect(await files.trashed()).toEqual([]);
  });
});

describe("soft-delete plugin — keys that escape the trash", () => {
  test("a delete that resolves out of the trash is trashed, not hard-deleted", async () => {
    const files = withSoftDelete({}, fs({ root: tempRoot() }));
    await files.upload("notes.txt", "keep me");
    // A filesystem resolves this to `notes.txt`; forwarding it as a trash
    // key's real delete would destroy the live file.
    await files.delete(".trash/../notes.txt");
    expect(await files.exists("notes.txt")).toBe(false);
    expect(await trashedKeys(files)).toEqual(["notes.txt"]);
    await files.restoreTrashed("notes.txt");
    expect(await bodyOf(files, "notes.txt")).toBe("keep me");
  });

  test("a differently cased trash key is a live key on a case-sensitive store", async () => {
    const adapter = fakeAdapter();
    const files = withSoftDelete({}, adapter);
    await files.upload(".TRASH/report.pdf", "mine");
    await files.delete(".TRASH/report.pdf");
    expect(adapter.has(".trash/.TRASH/report.pdf")).toBe(true);
  });

  test.each(["../notes.txt", "a/../../notes.txt", "..\\notes.txt"])(
    "purge() and restoreTrashed() refuse %s",
    async (key) => {
      const files = withSoftDelete();
      await files.upload("notes.txt", "live");
      await expect(files.purge(key)).rejects.toMatchObject({ code: "Invalid" });
      await expect(files.restoreTrashed(key)).rejects.toThrow(
        /resolves outside the trash/u
      );
      expect(await bodyOf(files, "notes.txt")).toBe("live");
    }
  );
});

describe("soft-delete plugin — trash collisions on hierarchical stores", () => {
  test("a trashed parent blocking a nested key names what to purge", async () => {
    const files = withSoftDelete({}, fs({ root: tempRoot() }));
    await files.upload("a", "file a");
    await files.delete("a");
    await files.upload("a/b", "file b");

    const failure = await files.delete("a/b").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FilesError);
    expect(failure).toMatchObject({ code: "Conflict" });
    expect((failure as FilesError).message).toMatch(
      /trashed copy of "a" \(".trash\/a"\) is in its way.*purge\("a"\)/u
    );
    expect((failure as FilesError).cause).toBeInstanceOf(FilesError);
    // Nothing was lost, and purging the blocker clears the way.
    expect(await bodyOf(files, "a/b")).toBe("file b");
    await files.purge("a");
    await files.delete("a/b");
    expect(await trashedKeys(files)).toEqual(["a/b"]);
  });

  test("a trashed nested key blocking its parent is named too", async () => {
    const adapter = conflicting();
    const files = withSoftDelete({}, adapter);
    await adapter.upload(".trash/a/b", new Uint8Array([1]));
    await files.upload("a", "file a");
    await expect(files.delete("a")).rejects.toThrow(
      /trashed copy of "a\/b" \(".trash\/a\/b"\).*purge\("a\/b"\)/u
    );
  });

  test("a conflict with nothing in the way surfaces unchanged", async () => {
    const files = withSoftDelete({}, conflicting());
    await files.upload("x/y", "1");
    await expect(files.delete("x/y")).rejects.toThrow(
      /^EISDIR: is a directory$/u
    );
  });

  test("a failure while looking for the blocker keeps the original conflict", async () => {
    const files = withSoftDelete(
      {},
      conflicting(() => Promise.reject(new Error("probe down")))
    );

    await files.upload("x/y", "1");
    await expect(files.delete("x/y")).rejects.toThrow(/EISDIR/u);
  });
});

/** A provider call that never answers, however it's cancelled. */
const hang = (): Promise<never> => Promise.withResolvers<never>().promise;

describe("soft-delete plugin — looking for what blocks a delete", () => {
  test.each([
    ["exists()", { exists: hang }],
    ["list()", { list: hang }],
  ])(
    "a hung %s is cut off by the caller's timeout",
    async (_name, stuck) => {
      const files = withSoftDelete({}, { ...conflicting(), ...stuck });
      await files.upload("x/y", "1");
      // The conflict itself is still what the caller sees.
      await expect(files.delete("x/y", { timeout: 10 })).rejects.toThrow(
        /^EISDIR: is a directory$/u
      );
    },
    1000
  );

  test("a hung exists() is cut off by the caller's signal", async () => {
    const files = withSoftDelete({}, conflicting(hang));
    await files.upload("x/y", "1");
    await expect(
      files.delete("x/y", { signal: AbortSignal.timeout(10) })
    ).rejects.toThrow(/^EISDIR: is a directory$/u);
  }, 1000);
});

describe("soft-delete plugin — trashed() metadata", () => {
  test("reports key, trashKey, size, lastModified, and etag", async () => {
    const files = withSoftDelete();
    await files.upload("docs/report.txt", "abcd");
    await files.delete("docs/report.txt");

    const [item] = await files.trashed();
    expect(item).toBeDefined();
    expect(item?.key).toBe("docs/report.txt");
    expect(item?.trashKey).toBe(".trash/docs/report.txt");
    expect(item?.size).toBe(4);
    expect(item?.lastModified).toBeGreaterThan(0);
    expect(item?.etag).toBeDefined();
  });

  test("pages through the whole trash", async () => {
    const files = createFiles({
      adapter: pagedAdapter(),
      plugins: [softDelete()],
    });

    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    await files.delete("a.txt");
    await files.delete("b.txt");

    expect(await files.trashed()).toHaveLength(2);
  });
});

describe("soft-delete plugin — list hiding", () => {
  test("hides trashed objects from a normal list", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    await files.delete("a.txt");

    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["b.txt"]);
  });

  test("shows trashed objects when listing within the trash prefix", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "1");
    await files.delete("a.txt");

    const { items } = await files.list({ prefix: ".trash" });
    expect(items.map((f) => f.key)).toEqual([".trash/a.txt"]);
  });

  test("leaves a trash-free list untouched", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["a.txt", "b.txt"]);
  });

  test("keeps the cursor when a page is filtered shorter", async () => {
    const files = createFiles({
      adapter: pagedAdapter(),
      plugins: [softDelete()],
    });

    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    // .trash/a.txt sorts before b.txt, so it's the first single-item page.
    await files.delete("a.txt");

    // The single-item page is the trash object; it's filtered out, but the
    // cursor still rides along so a follow-up page reaches "b.txt".
    const first = await files.list();
    expect(first.items).toEqual([]);
    expect(first.cursor).toBeDefined();
  });

  test("strips the trash folder from delimiter prefixes", async () => {
    const files = withSoftDelete({}, fakeAdapter({ supportsDelimiter: true }));
    await files.upload("photos/x.jpg", "1");
    // Creates .trash/photos/x.jpg.
    await files.delete("photos/x.jpg");

    const result = await files.list({ delimiter: "/" });
    expect(result.prefixes ?? []).not.toContain(".trash/");
  });
});

describe("soft-delete plugin — transparency", () => {
  test("passes reads and url() straight through", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "hello");
    expect(await bodyOf(files, "a.txt")).toBe("hello");
    expect(await files.head("a.txt")).toMatchObject({ key: "a.txt" });
    expect(await files.url("a.txt")).toContain("a.txt");
    const signed = await files.signedUploadUrl("a.txt", { expiresIn: 60 });
    expect(signed.url).toBeDefined();
  });
});

describe("soft-delete plugin — bulk delete", () => {
  test("soft-deletes every key, restorable afterwards", async () => {
    const files = withSoftDelete();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");

    const result = await files.delete(["a.txt", "b.txt"]);
    expect(result.results).toEqual(["a.txt", "b.txt"]);
    expect(await files.list().then((r) => r.items)).toEqual([]);

    await files.restoreTrashed("a.txt");
    expect(await bodyOf(files, "a.txt")).toBe("1");
  });
});

describe("soft-delete plugin — options", () => {
  test("honors a custom prefix", async () => {
    const files = withSoftDelete({ prefix: ".bin/" });
    await files.upload("a.txt", "1");
    await files.delete("a.txt");

    const [item] = await files.trashed();
    expect(item?.trashKey).toBe(".bin/a.txt");
    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual([]);
  });

  test("rejects an empty prefix", () => {
    expect(() => softDelete({ prefix: "///" })).toThrow(/must not be empty/u);
  });
});

describe("soft-delete plugin — option threading", () => {
  test("the caller's signal applies to the re-routed trash move", async () => {
    const inner = fakeAdapter();
    const seen: (AbortSignal | undefined)[] = [];

    const spying: Adapter = {
      ...inner,
      copy(from, to, opts) {
        seen.push(opts?.signal);

        return inner.copy(from, to, opts);
      },
    };

    const files = createFiles({ adapter: spying, plugins: [softDelete()] });
    await files.upload("a.txt", "x");
    const controller = new AbortController();
    // The re-routed move IS the user's delete — its signal must reach the
    // adapter (via the move's copy step).
    await files.delete("a.txt", { signal: controller.signal });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toBeDefined();
  });
});

describe("soft-delete plugin — error propagation", () => {
  test("surfaces a non-NotFound error from the trash move", async () => {
    const inner = fakeAdapter();

    const broken: Adapter = {
      ...inner,
      copy() {
        return Promise.reject(new Error("boom"));
      },
    };

    const files = createFiles({ adapter: broken, plugins: [softDelete()] });
    await files.upload("a.txt", "x");
    await expect(files.delete("a.txt")).rejects.toThrow(/boom/u);
  });
});

describe("soft-delete plugin — capabilities", () => {
  test("stops advertising the conditional delete it vetoes", () => {
    const adapter = conditionalAdapter();
    expect(createFiles({ adapter }).capabilities.conditional.delete).toBe(true);
    const { conditional } = withSoftDelete({}, adapter).capabilities;
    expect(conditional.delete).toBe(false);
    // Everything else is left as the adapter reports it.
    expect(conditional.create).toBe(true);
    expect(conditional.exactRead).toBe(true);
    expect(conditional.copy.sourceEtag).toBe(true);
  });
});

describe("soft-delete plugin — conditional policy", () => {
  test("a conditional delete of a key already in the trash is forwarded unchanged", async () => {
    // Trash-key deletes are real deletes (how purge works), forwarded to
    // `next` as-is — so the native compare-and-set is preserved and a caller
    // can purge one trashed generation atomically against a concurrent
    // restore. Only the non-trash path (delete → move) is vetoed.
    const plugin = softDelete();
    const { wrap } = plugin;

    if (!wrap) {
      throw new Error("soft-delete wrap missing");
    }

    const forwarded: FilesOperation[] = [];

    const next = ((op: FilesOperation) => {
      forwarded.push(op);

      return Promise.resolve();
    }) as PluginNext;

    const trashed: ConditionalFilesOperation = {
      etag: "etag-1",
      key: ".trash/notes.txt",
      kind: "delete",
      mode: "match",
    };

    await wrap(trashed, next);
    expect(forwarded).toEqual([trashed]);

    const live: ConditionalFilesOperation = {
      etag: "etag-1",
      key: "notes.txt",
      kind: "delete",
      mode: "match",
    };

    await expect(wrap(live, next)).rejects.toMatchObject({
      code: "Unsupported",
      permanent: true,
    });
    expect(forwarded).toHaveLength(1);
  });

  test("rejects conditional delete before invoking the provider pipeline", async () => {
    const plugin = softDelete();
    const { wrap } = plugin;

    if (!wrap) {
      throw new Error("soft-delete wrap missing");
    }

    let nextCalls = 0;

    const next = (() => {
      nextCalls += 1;

      return Promise.resolve();
    }) as PluginNext;

    const operation: ConditionalFilesOperation = {
      etag: "etag-1",
      key: "notes.txt",
      kind: "delete",
      mode: "match",
    };

    const failure = await wrap(operation, next).catch(
      (error: unknown) => error
    );

    expect(failure).toBeInstanceOf(FilesError);
    expect((failure as FilesError).permanent).toBe(true);
    expect((failure as Error).message).toMatch(/native compare-and-set/u);
    expect(nextCalls).toBe(0);

    const compatible: ConditionalFilesOperation[] = [
      { body: "new", key: "new.txt", kind: "upload", mode: "create" },
      {
        etag: "etag-1",
        key: "notes.txt",
        kind: "download",
        mode: "exact",
      },
      {
        destination: { type: "create" },
        from: "notes.txt",
        kind: "copy",
        mode: "conditional",
        source: { etag: "etag-1" },
        to: "copy.txt",
      },
    ];

    for (const candidate of compatible) {
      // eslint-disable-next-line no-await-in-loop -- each compatible conditional family must pass through once
      await wrap(candidate, next);
    }

    expect(nextCalls).toBe(3);
  });
});
