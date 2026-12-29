import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { fs } from "../src/fs/index.js";
import { createFiles, FilesError } from "../src/index.js";
import type {
  Adapter,
  ConditionalFilesOperation,
  Files,
  ListOptions,
  ListResult,
  PluginNext,
} from "../src/index.js";
import { memory } from "../src/memory/index.js";
import { versioning } from "../src/versioning/index.js";
import type { VersioningOptions } from "../src/versioning/index.js";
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

const withVersioning = (
  options: VersioningOptions = {},
  adapter: Adapter = fakeAdapter()
) => createFiles({ adapter, plugins: [versioning(options)] });

const bodyOf = (files: Files, key: string): Promise<string> =>
  files.download(key).then((file) => file.text());

// An adapter that returns at most one item per list page, to exercise the
// cursor loop in versions() without seeding 1000+ snapshots.
const pagedAdapter = (): Adapter => {
  const inner = fakeAdapter();

  return {
    ...inner,
    list(opts?: ListOptions): Promise<ListResult> {
      return inner.list({ ...opts, limit: 1 });
    },
  };
};

// The copy into the version store is the first call to read `key` after the
// plugin's head() found it, so a delete just before it is another caller's.
const removedBeforeCopy = (key: string): Adapter => {
  const inner = fakeAdapter();

  return {
    ...inner,
    async copy(from, to, opts) {
      if (from === key) {
        await inner.delete(key);
      }

      await inner.copy(from, to, opts);
    },
  };
};

describe("versioning plugin — snapshots on overwrite", () => {
  test("snapshots the prior bytes before an overwrite", async () => {
    const files = withVersioning();
    await files.upload("notes.txt", "v1");
    await files.upload("notes.txt", "v2");

    expect(await bodyOf(files, "notes.txt")).toBe("v2");
    const versions = await files.versions("notes.txt");
    expect(versions).toHaveLength(1);
    const [previous] = versions;
    expect(previous).toBeDefined();
    expect(await bodyOf(files, previous?.key ?? "")).toBe("v1");
  });

  test("the first write has nothing to snapshot", async () => {
    const files = withVersioning();
    await files.upload("a.txt", "only");
    expect(await files.versions("a.txt")).toEqual([]);
  });

  test("keeps one version per overwrite, newest first", async () => {
    const files = withVersioning();
    await files.upload("k", "1");
    await files.upload("k", "2");
    await files.upload("k", "3");

    const versions = await files.versions("k");
    expect(versions).toHaveLength(2);
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    // Newest snapshot first: "2" was saved when "3" was written.
    expect(bodies).toEqual(["2", "1"]);
  });
});

describe("versioning plugin — snapshots on delete, copy, move", () => {
  test("snapshots before a delete so it can be restored", async () => {
    const files = withVersioning();
    await files.upload("gone.txt", "bye");
    await files.delete("gone.txt");

    expect(await files.exists("gone.txt")).toBe(false);
    await files.restoreVersion("gone.txt");
    expect(await bodyOf(files, "gone.txt")).toBe("bye");
  });

  test("snapshots the destination of a copy before it is clobbered", async () => {
    const files = withVersioning();
    await files.upload("src.txt", "fresh");
    await files.upload("dst.txt", "old-dst");
    await files.copy("src.txt", "dst.txt");

    expect(await bodyOf(files, "dst.txt")).toBe("fresh");
    const versions = await files.versions("dst.txt");
    expect(versions).toHaveLength(1);
  });

  test("a copy to a brand-new key snapshots nothing", async () => {
    const files = withVersioning();
    await files.upload("src.txt", "x");
    await files.copy("src.txt", "new-dst.txt");
    expect(await files.versions("new-dst.txt")).toEqual([]);
  });

  test("snapshots the destination of a move, not the source", async () => {
    const files = withVersioning();
    await files.upload("from.txt", "moving");
    await files.upload("to.txt", "old-to");
    await files.move("from.txt", "to.txt");

    expect(await bodyOf(files, "to.txt")).toBe("moving");
    expect(await files.exists("from.txt")).toBe(false);
    expect(await files.versions("to.txt")).toHaveLength(1);
    // The source relocated rather than being destroyed, so it isn't versioned.
    expect(await files.versions("from.txt")).toEqual([]);
  });
});

describe("versioning plugin — restore", () => {
  test("restores the newest version when no id is given", async () => {
    const files = withVersioning();
    await files.upload("doc", "one");
    await files.upload("doc", "two");

    const restored = await files.restoreVersion("doc");
    expect(restored.key).toBe("doc");
    expect(await bodyOf(files, "doc")).toBe("one");
  });

  test("restores a specific version by id", async () => {
    const files = withVersioning();
    await files.upload("doc", "one");
    await files.upload("doc", "two");
    // Versions now hold snapshots of "one" and "two".
    await files.upload("doc", "three");

    const versions = await files.versions("doc");
    const oldest = versions.at(-1);
    expect(oldest).toBeDefined();
    await files.restoreVersion("doc", oldest?.versionId);
    expect(await bodyOf(files, "doc")).toBe("one");
  });

  test("snapshots the current bytes first, so a restore is reversible", async () => {
    const files = withVersioning();
    await files.upload("doc", "one");
    // Live is "two" with one version ("one").
    await files.upload("doc", "two");

    // Live becomes "one"; "two" gets snapshotted on the way.
    await files.restoreVersion("doc");
    expect(await bodyOf(files, "doc")).toBe("one");

    const versions = await files.versions("doc");
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    expect(bodies).toContain("two");
  });

  test("throws when the key has no versions", async () => {
    const files = withVersioning();
    await expect(files.restoreVersion("never.txt")).rejects.toThrow(
      /no versions to restore for "never\.txt"/u
    );
  });

  test("throws when the given version id does not exist", async () => {
    const files = withVersioning();
    await files.upload("doc", "one");
    await files.upload("doc", "two");
    await expect(files.restoreVersion("doc", "nope")).rejects.toThrow(
      /no version "nope" for "doc"/u
    );
  });
});

describe("versioning plugin — versions() metadata", () => {
  test("reports id, key, size, lastModified, and etag", async () => {
    const files = withVersioning();
    await files.upload("m.txt", "abcd");
    await files.upload("m.txt", "ef");

    const [version] = await files.versions("m.txt");
    expect(version).toBeDefined();
    expect(version?.key).toBe(`.versions/m.txt/${version?.versionId}`);
    // The snapshotted "abcd".
    expect(version?.size).toBe(4);
    expect(version?.etag).toBeDefined();
    expect(version?.lastModified).toBeGreaterThan(0);
    const padded = String(version?.lastModified).padStart(16, "0");
    // `<taken>-<modified>-<etag>`: the id leads with the snapshot time, then
    // encodes the source object's last-modified time.
    const [taken, modified] = version?.versionId.split("-") ?? [];
    expect(modified).toBe(padded);
    expect(Number(taken)).toBeGreaterThanOrEqual(version?.lastModified ?? 0);
  });
});

describe("versioning plugin — objects without an ETag or mtime", () => {
  test("the version id tags them `x` and falls back to the snapshot time", async () => {
    // A backend that reports neither an ETag nor a last-modified time.
    const base = fakeAdapter();

    const adapter: Adapter = {
      ...base,
      head: async (key, opts) => {
        const {
          etag: _etag,
          lastModified: _modified,
          ...info
        } = await base.head(key, opts);

        return info;
      },
    };

    const files = withVersioning({}, adapter);
    await files.upload("n.txt", "v1");
    await files.upload("n.txt", "v2");

    const [version] = await files.versions("n.txt");
    const [taken, modified, tag] = version?.versionId.split("-") ?? [];
    expect(tag).toBe("x");
    expect(modified).toBe(taken);
  });
});

// A native move keeps the source's older mtime, so the snapshot of the
// moved-in bytes carries an *older* mtime than the snapshot taken before it.
const movedOlderObject = async (limit?: number) => {
  const adapter = memory();

  const files = createFiles({
    adapter,
    plugins: [versioning(limit === undefined ? {} : { limit })],
  });

  await files.upload("a", "A");
  await files.upload("b", "B1");

  const entryOf = (key: string) => {
    const entry = adapter.raw.get(key);

    if (!entry) {
      throw new Error(`missing ${key}`);
    }

    return entry;
  };

  entryOf("a").lastModified = 2_000_000;
  entryOf("b").lastModified = 1_000_000;
  // Snapshots "A"; "a" is now "B1", still stamped 1_000_000.
  await files.move("b", "a");
  // Snapshots "B1".
  await files.upload("a", "C");

  return files;
};

describe("versioning plugin — snapshot-time ordering", () => {
  test("restoreVersion() undoes the last change, whatever the mtimes", async () => {
    const files = await movedOlderObject();
    const versions = await files.versions("a");
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    expect(bodies).toEqual(["B1", "A"]);
    // lastModified still reports the snapshotted object's own mtime.
    expect(versions.map((v) => v.lastModified)).toEqual([1_000_000, 2_000_000]);
    await files.restoreVersion("a");
    expect(await bodyOf(files, "a")).toBe("B1");
  });

  test("limit prunes by snapshot time, keeping the fresh snapshot", async () => {
    const files = await movedOlderObject(1);
    const versions = await files.versions("a");
    expect(versions).toHaveLength(1);
    expect(await bodyOf(files, versions[0]?.key ?? "")).toBe("B1");
  });

  test("ids from earlier releases still parse and sort before newer ones", async () => {
    const adapter = memory();
    const files = createFiles({ adapter, plugins: [versioning()] });
    // An old-format `<modified>-<etag>` snapshot, as a prior release wrote it.
    const legacy = `${String(1000).padStart(16, "0")}-etag1`;
    await files.upload(`.versions/k/${legacy}`, "old");
    await files.upload("k", "v1");
    await files.upload("k", "v2");

    const versions = await files.versions("k");
    expect(versions.map((v) => v.versionId).at(-1)).toBe(legacy);
    expect(versions.at(-1)?.lastModified).toBe(1000);
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    expect(bodies).toEqual(["v1", "old"]);
  });
});

describe("versioning plugin — onto itself", () => {
  test("copy and move of a key onto itself take no snapshot", async () => {
    const files = withVersioning({ limit: 1 }, memory());
    await files.upload("k", "v1");
    await files.upload("k", "v2");
    const before = await files.versions("k");
    expect(before).toHaveLength(1);

    await files.move("k", "k");
    await files.copy("k", "k");

    // The no-ops neither added a version nor, under the limit, evicted "v1".
    const after = await files.versions("k");
    expect(after.map((v) => v.versionId)).toEqual(
      before.map((v) => v.versionId)
    );
    expect(await bodyOf(files, after[0]?.key ?? "")).toBe("v1");
    expect(await bodyOf(files, "k")).toBe("v2");
  });
});

describe("versioning plugin — list hiding", () => {
  test("hides version objects from a normal list", async () => {
    const files = withVersioning();
    await files.upload("a.txt", "1");
    // The overwrite creates a .versions/ object.
    await files.upload("a.txt", "2");

    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["a.txt"]);
  });

  test("shows version objects when listing within the version prefix", async () => {
    const files = withVersioning();
    await files.upload("a.txt", "1");
    await files.upload("a.txt", "2");

    const { items } = await files.list({ prefix: ".versions" });
    expect(items).toHaveLength(1);
    expect(items[0]?.key.startsWith(".versions/a.txt/")).toBe(true);
  });

  test("leaves a version-free list untouched", async () => {
    const files = withVersioning();
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["a.txt", "b.txt"]);
  });

  test("strips the version folder from delimiter prefixes", async () => {
    const files = withVersioning({}, fakeAdapter({ supportsDelimiter: true }));
    await files.upload("photos/x.jpg", "1");
    // .versions/photos/... is created.
    await files.upload("photos/x.jpg", "2");

    const result = await files.list({ delimiter: "/" });
    expect(result.prefixes ?? []).toEqual(["photos/"]);
    expect(result.prefixes ?? []).not.toContain(".versions/");
  });
});

describe("versioning plugin — version store is inert", () => {
  test("does not version writes that target the version prefix", async () => {
    const files = withVersioning();
    await files.upload(".versions/manual", "x");
    // An overwrite, but inside the store, so it isn't itself versioned.
    await files.upload(".versions/manual", "y");

    const { items } = await files.list({ prefix: ".versions/manual" });
    expect(items.map((f) => f.key)).toEqual([".versions/manual"]);
  });

  test("passes reads and url() straight through", async () => {
    const files = withVersioning();
    await files.upload("a.txt", "hello");
    expect(await bodyOf(files, "a.txt")).toBe("hello");
    expect(await files.head("a.txt")).toMatchObject({ key: "a.txt" });
    expect(await files.url("a.txt")).toContain("a.txt");
    const signed = await files.signedUploadUrl("a.txt", { expiresIn: 60 });
    expect(signed.url).toBeDefined();
  });
});

describe("versioning plugin — limit", () => {
  test("prunes the oldest versions beyond the limit", async () => {
    const files = withVersioning({ limit: 2 });

    for (const value of ["1", "2", "3", "4", "5"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
    }

    const versions = await files.versions("k");
    expect(versions).toHaveLength(2);
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    // The two newest snapshots: "4" (saved writing "5") and "3".
    expect(bodies).toEqual(["4", "3"]);
  });

  test("keeps everything when under the limit", async () => {
    const files = withVersioning({ limit: 10 });
    await files.upload("k", "1");
    await files.upload("k", "2");
    expect(await files.versions("k")).toHaveLength(1);
  });

  test("restore works with limit: 1 and keeps the pre-restore bytes", async () => {
    const files = withVersioning({ limit: 1 });
    await files.upload("k", "v1");
    await files.upload("k", "v2");
    // The restore's own snapshot (of "v2") pushes the sole kept version past
    // the limit; pruning it before the copy would fail the restore and destroy
    // the version. The restore must land first, then the limit applies.
    await files.restoreVersion("k");
    expect(await bodyOf(files, "k")).toBe("v1");
    const versions = await files.versions("k");
    expect(versions).toHaveLength(1);
    expect(await bodyOf(files, versions[0]?.key ?? "")).toBe("v2");
  });

  test("restoring the oldest kept version under a limit works", async () => {
    const files = withVersioning({ limit: 2 });

    for (const value of ["v1", "v2", "v3"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
    }

    const before = await files.versions("k");
    expect(before).toHaveLength(2);
    const oldest = before.at(-1);
    await files.restoreVersion("k", oldest?.versionId);
    expect(await bodyOf(files, "k")).toBe("v1");
    // The oldest version was consumed by the prune only after it was copied
    // back; the two newest snapshots ("v2" and the pre-restore "v3") remain.
    const after = await files.versions("k");
    const bodies = await Promise.all(after.map((v) => bodyOf(files, v.key)));
    expect(bodies).toEqual(["v3", "v2"]);
  });

  test("a failed write doesn't evict history", async () => {
    const base = fakeAdapter();
    let failUploads = false;

    const flaky: Adapter = {
      ...base,
      upload: (key, body, opts) =>
        failUploads
          ? Promise.reject(new FilesError("Provider", "storage hiccup"))
          : base.upload(key, body, opts),
    };

    const files = withVersioning({ limit: 2 }, flaky);

    for (const value of ["v1", "v2", "v3"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
    }

    failUploads = true;

    for (const attempt of ["x1", "x2"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential failing writes
      await expect(files.upload("k", attempt)).rejects.toThrow(
        "storage hiccup"
      );
    }

    failUploads = false;
    // The real versions are still there ("v2", "v1"), alongside the copies of
    // "v3" the failed writes snapshotted; nothing was pruned for a failure.
    const history = await files.versions("k");
    const kept = await Promise.all(history.map((v) => bodyOf(files, v.key)));
    expect(kept).toEqual(["v3", "v3", "v2", "v1"]);
    // The next write that lands prunes back down to the limit, dropping the
    // repeated copies of "v3" before "v2".
    await files.upload("k", "v4");
    const pruned = await files.versions("k");
    const left = await Promise.all(pruned.map((v) => bodyOf(files, v.key)));
    expect(left).toEqual(["v3", "v2"]);
    expect(await bodyOf(files, "k")).toBe("v4");
  });

  test("two uploads of the same bytes are two versions", async () => {
    const files = withVersioning({ limit: 2 });

    for (const value of ["v1", "same", "same", "v4"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
      // eslint-disable-next-line no-await-in-loop -- the uploads need different last-modified times
      await Bun.sleep(2);
    }

    const history = await files.versions("k");
    const kept = await Promise.all(history.map((v) => bodyOf(files, v.key)));
    expect(kept).toEqual(["same", "same"]);
  });

  test("copies of an object without an ETag all count", async () => {
    const base = fakeAdapter();

    const files = withVersioning(
      { limit: 1 },
      {
        ...base,
        head: async (key, opts) => {
          const { etag: _etag, ...info } = await base.head(key, opts);

          return { ...info, lastModified: 1000 };
        },
      }
    );

    for (const value of ["v1", "v2", "v3"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
    }

    const history = await files.versions("k");
    const kept = await Promise.all(history.map((v) => bodyOf(files, v.key)));
    expect(kept).toEqual(["v2"]);
  });

  test("rejects a non-positive limit", () => {
    expect(() => versioning({ limit: 0 })).toThrow(/positive integer/u);
    expect(() => versioning({ limit: 1.5 })).toThrow(/positive integer/u);
  });
});

describe("versioning plugin — options", () => {
  test("honors a custom prefix", async () => {
    const files = withVersioning({ prefix: "history/" });
    await files.upload("a.txt", "1");
    await files.upload("a.txt", "2");

    const [version] = await files.versions("a.txt");
    expect(version?.key.startsWith("history/a.txt/")).toBe(true);
    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["a.txt"]);
  });

  test("rejects an empty prefix", () => {
    expect(() => versioning({ prefix: "///" })).toThrow(/must not be empty/u);
  });
});

describe("versioning plugin — paginated history", () => {
  test("pages through every version", async () => {
    const files = createFiles({
      adapter: pagedAdapter(),
      plugins: [versioning()],
    });

    await files.upload("k", "1");
    await files.upload("k", "2");
    // Two snapshots, returned one page at a time.
    await files.upload("k", "3");

    const versions = await files.versions("k");
    expect(versions).toHaveLength(2);
  });

  test("prune sees past the first list page", async () => {
    // One-item pages: a single-page prune would count at most one version
    // and never enforce the limit.
    const files = createFiles({
      adapter: pagedAdapter(),
      plugins: [versioning({ limit: 2 })],
    });

    for (const value of ["1", "2", "3", "4", "5"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("k", value);
    }

    const versions = await files.versions("k");
    expect(versions).toHaveLength(2);
    const bodies = await Promise.all(versions.map((v) => bodyOf(files, v.key)));
    expect(bodies).toEqual(["4", "3"]);
  });
});

describe("versioning plugin — bulk operations", () => {
  test("snapshots before a bulk-upload overwrite", async () => {
    // The snapshot re-routes to `head` + `copy` via `next`; this exercises that
    // a cross-kind sub-op works inside a bulk upload, not just a single one.
    const files = withVersioning();
    await files.upload("a.txt", "v1");
    const result = await files.upload([{ body: "v2", key: "a.txt" }]);

    expect(result.results).toHaveLength(1);
    expect(await bodyOf(files, "a.txt")).toBe("v2");
    const versions = await files.versions("a.txt");
    expect(versions).toHaveLength(1);
    expect(await bodyOf(files, versions[0]?.key ?? "")).toBe("v1");
  });

  test("snapshots before a bulk delete so it can be restored", async () => {
    const files = withVersioning();
    await files.upload("gone.txt", "bye");
    const result = await files.delete(["gone.txt"]);

    expect(result.results).toEqual(["gone.txt"]);
    expect(await files.exists("gone.txt")).toBe(false);
    await files.restoreVersion("gone.txt");
    expect(await bodyOf(files, "gone.txt")).toBe("bye");
  });
});

describe("versioning plugin — nested keys", () => {
  test("versions() of a key excludes a nested key's snapshots", async () => {
    const files = withVersioning();
    await files.upload("a", "a-v1");
    await files.upload("a", "a-v2");
    await files.upload("a/b", "ab-v1");
    await files.upload("a/b", "ab-v2");

    const ofA = await files.versions("a");
    expect(ofA).toHaveLength(1);
    expect(await bodyOf(files, ofA[0]?.key ?? "")).toBe("a-v1");
    const ofAb = await files.versions("a/b");
    expect(ofAb).toHaveLength(1);
    expect(await bodyOf(files, ofAb[0]?.key ?? "")).toBe("ab-v1");
  });

  test("restore() of a key never picks up a nested key's snapshot", async () => {
    const files = withVersioning();
    await files.upload("a", "a-v1");
    await files.upload("a", "a-v2");
    // Snapshotted *after* a's versions, so its id would sort newest if it
    // leaked into a's history.
    await files.upload("a/b", "ab-v1");
    await files.upload("a/b", "ab-v2");

    await files.restoreVersion("a");
    expect(await bodyOf(files, "a")).toBe("a-v1");
  });

  test("rejects a versionId containing a slash", async () => {
    const files = withVersioning();
    await files.upload("a", "a-v1");
    await files.upload("a", "a-v2");
    await files.upload("a/b", "ab-v1");
    await files.upload("a/b", "ab-v2");

    const [nested] = await files.versions("a/b");
    await expect(
      files.restoreVersion("a", `b/${nested?.versionId}`)
    ).rejects.toThrow(/version ids never contain/u);
  });

  test.each([
    ["a backslash climb into another key", "..\\..\\..\\users\\2\\secret\\"],
    ["a backslash into a nested key", "b\\"],
    ["a dot segment", ".."],
    ["a current-dir segment", "."],
    ["nothing at all", ""],
    ["a NUL byte", "\0"],
    ["an embedded climb", "x..y"],
  ])("rejects a versionId with %s", async (_name, spelling) => {
    const files = withVersioning();
    await files.upload("users/1/a", "mine-v1");
    await files.upload("users/1/a", "mine-v2");
    await files.upload("users/2/secret", "theirs-v1");
    await files.upload("users/2/secret", "theirs-v2");
    const [theirs] = await files.versions("users/2/secret");

    const id = /[/\\]$/u.test(spelling)
      ? `${spelling}${theirs?.versionId}`
      : spelling;

    await expect(files.restoreVersion("users/1/a", id)).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/version ids never contain/u),
    });
    expect(await bodyOf(files, "users/1/a")).toBe("mine-v2");
  });

  test("pruning a key leaves a nested key's snapshots alone", async () => {
    const files = withVersioning({ limit: 1 });

    // a/b accrues two snapshots first, so they'd be counted (and the parent's
    // own snapshot pruned) if the nested dir leaked into a's listing.
    for (const value of ["1", "2", "3"]) {
      // eslint-disable-next-line no-await-in-loop -- sequential overwrites build ordered version history
      await files.upload("a/b", value);
    }

    await files.upload("a", "a-v1");
    await files.upload("a", "a-v2");

    const ofA = await files.versions("a");
    expect(ofA).toHaveLength(1);
    expect(await bodyOf(files, ofA[0]?.key ?? "")).toBe("a-v1");
    // a/b's own history is intact (limit applies per key: newest survivor).
    const ofAb = await files.versions("a/b");
    expect(ofAb).toHaveLength(1);
    expect(await bodyOf(files, ofAb[0]?.key ?? "")).toBe("2");
  });
});

describe("versioning plugin — error propagation", () => {
  test("surfaces a non-NotFound error from the snapshot head", async () => {
    const inner = fakeAdapter();

    const broken: Adapter = {
      ...inner,
      head() {
        return Promise.reject(new Error("boom"));
      },
    };

    const files = createFiles({ adapter: broken, plugins: [versioning()] });
    await expect(files.upload("a.txt", "x")).rejects.toThrow(/boom/u);
  });
});

describe("versioning plugin — a key removed before its snapshot", () => {
  test.each<[string, (files: Files) => Promise<unknown>, string | undefined]>([
    ["upload", (files) => files.upload("a.txt", "new"), "new"],
    ["delete", (files) => files.delete("a.txt"), undefined],
    ["copy onto it", (files) => files.copy("src.txt", "a.txt"), "src"],
    ["move onto it", (files) => files.move("src.txt", "a.txt"), "src"],
  ])("%s goes ahead without a version", async (_name, run, expected) => {
    const files = withVersioning({ limit: 1 }, removedBeforeCopy("a.txt"));
    await files.upload("a.txt", "old");
    await files.upload("src.txt", "src");

    await run(files);

    expect(await files.versions("a.txt")).toEqual([]);
    expect(await files.exists("a.txt")).toBe(expected !== undefined);

    if (expected !== undefined) {
      expect(await bodyOf(files, "a.txt")).toBe(expected);
    }
  });

  test("an object that replaced the removed one gets the version instead", async () => {
    const inner = fakeAdapter();
    let raced = false;

    const files = withVersioning(
      {},
      {
        ...inner,
        copy(from, to, opts) {
          if (raced) {
            return inner.copy(from, to, opts);
          }

          raced = true;

          return (async () => {
            await inner.upload("a.txt", "theirs");
            throw new FilesError("NotFound", "gone for a moment");
          })();
        },
      }
    );

    await files.upload("a.txt", "old");
    await files.upload("a.txt", "mine");

    expect(await bodyOf(files, "a.txt")).toBe("mine");
    const [version, ...rest] = await files.versions("a.txt");
    expect(await bodyOf(files, version?.key ?? "")).toBe("theirs");
    expect(rest).toEqual([]);
  });

  test("a copy that reports NotFound for an object still there fails the write", async () => {
    const inner = fakeAdapter();

    const files = withVersioning(
      {},
      {
        ...inner,
        copy: () =>
          Promise.reject(new FilesError("NotFound", "550 can't create it")),
      }
    );

    await files.upload("a.txt", "v1");

    await expect(files.upload("a.txt", "v2")).rejects.toMatchObject({
      code: "NotFound",
      message: "550 can't create it",
    });

    expect(await bodyOf(files, "a.txt")).toBe("v1");
  });
});

describe("versioning plugin — capabilities", () => {
  test("stops advertising the conditional mutations it vetoes", () => {
    const adapter = conditionalAdapter();
    expect(createFiles({ adapter }).capabilities.conditional.create).toBe(true);
    const { conditional } = withVersioning({}, adapter).capabilities;
    expect(conditional).toEqual({
      copy: {
        atomicSourceDestination: false,
        destinationCreate: false,
        destinationReplace: false,
        sourceEtag: false,
      },
      create: false,
      delete: false,
      // Exact reads pass straight through, so they stay advertised.
      exactRead: true,
      multipart: { create: false, replace: false },
      replace: false,
    });
  });
});

describe("versioning plugin — conditional policy", () => {
  test("rejects conditional mutations before snapshot or provider I/O", async () => {
    const plugin = versioning();
    const { wrap } = plugin;

    if (!wrap) {
      throw new Error("versioning wrap missing");
    }

    let nextCalls = 0;

    const next = (() => {
      nextCalls += 1;

      return Promise.resolve();
    }) as PluginNext;

    const operations: ConditionalFilesOperation[] = [
      { body: "v2", key: "notes.txt", kind: "upload", mode: "create" },
      { etag: "etag-1", key: "notes.txt", kind: "delete", mode: "match" },
      {
        destination: { type: "create" },
        from: "staging.txt",
        kind: "copy",
        mode: "conditional",
        source: { etag: "etag-1" },
        to: "notes.txt",
      },
    ];

    for (const operation of operations) {
      // eslint-disable-next-line no-await-in-loop -- each rejected operation must be inspected independently
      const failure = await wrap(operation, next).catch(
        (error: unknown) => error
      );

      expect(failure).toBeInstanceOf(FilesError);
      expect((failure as FilesError).permanent).toBe(true);
      expect((failure as Error).message).toMatch(/native compare-and-set/u);
    }

    expect(nextCalls).toBe(0);

    await wrap(
      {
        etag: "etag-1",
        key: "notes.txt",
        kind: "download",
        mode: "exact",
      },
      next
    );
    expect(nextCalls).toBe(1);
  });
});

describe("versioning plugin — keys spelled like the version store", () => {
  test("a key that resolves out of the store is still snapshotted", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "files-versions-"));
    const files = withVersioning({}, fs({ root }));
    await files.upload("notes.txt", "v1");
    // A filesystem resolves this to `notes.txt`; skipping its snapshot as a
    // store key would overwrite the live file with no history.
    await files.upload(".versions/../notes.txt", "v2");
    expect(await bodyOf(files, "notes.txt")).toBe("v2");
    expect(await files.versions("notes.txt")).toHaveLength(1);
    await files.restoreVersion("notes.txt");
    expect(await bodyOf(files, "notes.txt")).toBe("v1");
  });

  test("an ignore prefix is matched the same way", async () => {
    const root = mkdtempSync(path.join(tmpdir(), "files-versions-"));
    const files = withVersioning({ ignore: ["scratch"] }, fs({ root }));
    await files.upload("notes.txt", "v1");
    await files.upload("scratch/../notes.txt", "v2");
    expect(await files.versions("notes.txt")).toHaveLength(1);
  });

  test("a differently cased store key is a live key on a case-sensitive store", async () => {
    const files = withVersioning();
    await files.upload(".VERSIONS/report.pdf", "v1");
    await files.upload(".VERSIONS/report.pdf", "v2");
    expect(await files.versions(".VERSIONS/report.pdf")).toHaveLength(1);
  });
});
