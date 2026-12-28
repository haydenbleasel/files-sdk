import { describe, expect, test } from "bun:test";

import {
  createFiles,
  createStoredFile,
  Files,
  FilesError,
} from "../src/index.js";
import type {
  Adapter,
  ConditionalFilesOperation,
  DownloadOptions,
  FileEvent,
  FilesPlugin,
  ListOptions,
  ListResult,
  PluginNext,
} from "../src/index.js";
import { memory } from "../src/memory/index.js";
import { softDelete } from "../src/soft-delete/index.js";
import { tiering } from "../src/tiering/index.js";
import type { TieringOptions, TierRouter } from "../src/tiering/index.js";
import { fakeAdapter, withCapabilities } from "./fake-adapter.js";
import type { FakeAdapter } from "./fake-adapter.js";

/** Route the `cold/` prefix to cold, everything else to hot. */
const prefixRoute: TierRouter = ({ key }) =>
  key.startsWith("cold/") ? "cold" : "hot";

/** Route bodies larger than 10 bytes to cold (size-based; needs fallback). */
const sizeRoute: TierRouter = ({ size }) =>
  size !== undefined && size > 10 ? "cold" : "hot";

interface Harness {
  files: ReturnType<typeof createFiles> & {
    tierOf: (key: string) => Promise<"hot" | "cold" | undefined>;
    tier: (key: string, target: "hot" | "cold") => Promise<void>;
  };
  hot: FakeAdapter;
  cold: FakeAdapter;
}

const harness = (
  route: TierRouter,
  opts: {
    fallback?: boolean;
    hot?: Parameters<typeof fakeAdapter>[0];
    cold?: Parameters<typeof fakeAdapter>[0];
    coldOverride?: (base: FakeAdapter) => Adapter;
  } = {}
): Harness => {
  const hot = fakeAdapter(opts.hot);
  const coldBase = fakeAdapter(opts.cold);

  const cold = (opts.coldOverride ? opts.coldOverride(coldBase) : coldBase) as
    | FakeAdapter
    | Adapter;

  const tierOpts: TieringOptions = {
    cold,
    route,
    ...(opts.fallback && { fallback: true }),
  };

  const files = createFiles({
    adapter: hot,
    plugins: [tiering(tierOpts)],
  }) as Harness["files"];

  return { cold: coldBase, files, hot };
};

// Caps every list page at one item, to drive the composite-cursor loop without
// seeding hundreds of objects.
const pagedAdapter = (config?: { supportsDelimiter?: boolean }): Adapter => {
  const inner = fakeAdapter(config);

  return {
    ...inner,
    list(o?: ListOptions): Promise<ListResult> {
      return inner.list({ ...o, limit: 1 });
    },
  };
};

// Caps list pages at two entries, so a delimiter page can hold both a file
// and a folder.
const twoPerPage = (): Adapter => {
  const inner = fakeAdapter({ supportsDelimiter: true });

  return {
    ...inner,
    list(o?: ListOptions): Promise<ListResult> {
      return inner.list({ ...o, limit: 2 });
    },
  };
};

/** A fake that presigns like S3: `url()` never checks the object exists. */
const presigning = (name: string, base: FakeAdapter): Adapter => ({
  ...base,
  url: (key) => Promise.resolve(`https://${name}.example/${key}`),
});

describe("tiering — construction", () => {
  test("requires a cold adapter", () => {
    expect(() =>
      tiering({ route: prefixRoute } as unknown as TieringOptions)
    ).toThrow(/cold adapter is required/u);
  });

  test("requires a route function", () => {
    expect(() =>
      tiering({ cold: fakeAdapter() } as unknown as TieringOptions)
    ).toThrow(/route function is required/u);
  });
});

describe("tiering — prefix routing (deterministic)", () => {
  test("upload lands in the routed tier", async () => {
    const { files, hot, cold } = harness(prefixRoute);
    await files.upload("photo.jpg", "hot-body");
    await files.upload("cold/archive.zip", "cold-body");

    expect(hot.has("photo.jpg")).toBe(true);
    expect(cold.has("photo.jpg")).toBe(false);
    expect(cold.has("cold/archive.zip")).toBe(true);
    expect(hot.has("cold/archive.zip")).toBe(false);
  });

  test("download / head / url read from the routed tier", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("a.txt", "hot");
    await files.upload("cold/b.txt", "cold");

    expect(await files.download("a.txt").then((f) => f.text())).toBe("hot");
    // A cold-only key that wrongly hit hot would throw NotFound from the fake.
    expect(await files.download("cold/b.txt").then((f) => f.text())).toBe(
      "cold"
    );
    expect(await files.head("cold/b.txt")).toMatchObject({ key: "cold/b.txt" });
    // A successful url() on a cold-only key proves it routed to cold (the fake
    // throws NotFound otherwise); the key is URL-encoded in the result.
    expect(await files.url("cold/b.txt")).toContain("cold%2Fb.txt");
  });

  test("exists checks only the routed tier", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("cold/x", "1");
    expect(await files.exists("cold/x")).toBe(true);
    // Routed to hot, never written → false without probing cold.
    expect(await files.exists("missing")).toBe(false);
  });

  test("delete removes from the routed tier", async () => {
    const { files, cold } = harness(prefixRoute);
    await files.upload("cold/x", "1");
    await files.delete("cold/x");
    expect(cold.has("cold/x")).toBe(false);
    expect(await files.exists("cold/x")).toBe(false);
  });

  test("signedUploadUrl signs against the routed tier", async () => {
    const { files } = harness(prefixRoute, {
      coldOverride: (base) => ({
        ...base,
        signedUploadUrl: () =>
          Promise.resolve({
            headers: {},
            method: "PUT",
            url: "https://cold.example/signed",
          }),
      }),
    });

    const hotSign = await files.signedUploadUrl("a.txt", { expiresIn: 60 });

    const coldSign = await files.signedUploadUrl("cold/a.txt", {
      expiresIn: 60,
    });

    expect(hotSign.url).toContain("fake.local");
    expect(coldSign.url).toBe("https://cold.example/signed");
  });
});

describe("tiering — copy / move", () => {
  test("same-tier copy stays native", async () => {
    const { files, hot } = harness(prefixRoute);
    await files.upload("a.txt", "body");
    await files.copy("a.txt", "b.txt");
    expect(hot.has("a.txt")).toBe(true);
    expect(hot.has("b.txt")).toBe(true);
  });

  test("cross-tier copy streams the bytes and keeps the source", async () => {
    const { files, hot, cold } = harness(prefixRoute);
    await files.upload("a.txt", "payload");
    await files.copy("a.txt", "cold/a.txt");

    // Source untouched.
    expect(hot.has("a.txt")).toBe(true);
    expect(cold.has("cold/a.txt")).toBe(true);
    expect(await files.download("cold/a.txt").then((f) => f.text())).toBe(
      "payload"
    );
  });

  test("cross-tier copy streams the source instead of buffering it", async () => {
    const { files, hot } = harness(prefixRoute);
    await files.upload("a.txt", "payload");
    // Record what the hot adapter is asked for: a default download buffers
    // the whole body on real adapters, so the cross-tier read must ask for a
    // stream — otherwise a multi-GB copy materializes the object in memory.
    const seen: (DownloadOptions | undefined)[] = [];
    const original = hot.download.bind(hot);
    hot.download = (key, opts) => {
      seen.push(opts);

      return original(key, opts);
    };

    await files.copy("a.txt", "cold/a.txt");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.as).toBe("stream");
    expect(await files.download("cold/a.txt").then((f) => f.text())).toBe(
      "payload"
    );
  });

  test("cross-tier copy preserves content type and metadata", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("a.json", '{"x":1}', {
      contentType: "application/json",
      metadata: { owner: "ada" },
    });
    await files.copy("a.json", "cold/a.json");
    const head = await files.head("cold/a.json");
    expect(head.contentType).toBe("application/json");
    expect(head.metadata).toEqual({ owner: "ada" });
  });

  test("cross-tier move deletes the source", async () => {
    const { files, hot, cold } = harness(prefixRoute);
    await files.upload("a.txt", "x");
    await files.move("a.txt", "cold/a.txt");
    expect(hot.has("a.txt")).toBe(false);
    expect(cold.has("cold/a.txt")).toBe(true);
  });

  test("same-tier move on the hot tier is native", async () => {
    const { files, hot } = harness(prefixRoute);
    await files.upload("a.txt", "x");
    await files.move("a.txt", "b.txt");
    expect(hot.has("a.txt")).toBe(false);
    expect(hot.has("b.txt")).toBe(true);
  });

  test("same-tier copy on the cold tier is native", async () => {
    const { files, cold } = harness(prefixRoute);
    await files.upload("cold/a.txt", "body");
    await files.copy("cold/a.txt", "cold/b.txt");
    expect(cold.has("cold/a.txt")).toBe(true);
    expect(cold.has("cold/b.txt")).toBe(true);
  });

  test("same-tier move on the cold tier is native", async () => {
    const { files, cold } = harness(prefixRoute);
    await files.upload("cold/a.txt", "x");
    await files.move("cold/a.txt", "cold/b.txt");
    expect(cold.has("cold/a.txt")).toBe(false);
    expect(cold.has("cold/b.txt")).toBe(true);
  });

  test("a fallback copy locates the source and dedups the destination", async () => {
    const { files, hot, cold } = harness(sizeRoute, { fallback: true });
    // Upload routes to hot (4 bytes).
    await files.upload("k", "tiny");
    // Seed a stale destination copy in the cold tier the copy won't land in.
    await cold.upload("k2", "stale");
    // Destination routes to hot (sizeless), so the cold copy is evicted.
    await files.copy("k", "k2");
    expect(hot.has("k2")).toBe(true);
    expect(cold.has("k2")).toBe(false);
    expect(await files.download("k2").then((f) => f.text())).toBe("tiny");
  });
});

describe("tiering — a source both tiers hold", () => {
  const big = "x".repeat(50);

  // What a failed eviction or a presigned upload leaves behind: reads find the
  // hot copy, and the cold one is stale.
  const shadowed = async (plugins: FilesPlugin[] = []) => {
    const hot = fakeAdapter();
    const cold = fakeAdapter();

    const files = new Files({
      adapter: hot,
      plugins: [
        ...plugins,
        tiering({ cold, fallback: true, route: sizeRoute }),
      ],
    });

    await cold.upload("a.txt", big);
    await hot.upload("a.txt", "current");

    return { cold, files, hot };
  };

  test("move clears the source from both tiers", async () => {
    const { cold, files } = await shadowed();
    await files.move("a.txt", "b.txt");
    expect(await files.exists("a.txt")).toBe(false);
    expect(cold.has("a.txt")).toBe(false);
    expect(await files.download("b.txt").then((f) => f.text())).toBe("current");
  });

  test("a soft delete doesn't bring the stale copy back", async () => {
    const { files } = await shadowed([softDelete()]);
    await files.delete("a.txt");
    expect(await files.exists("a.txt")).toBe(false);
  });

  test("a move that can't clear the stale copy leaves the source to retry", async () => {
    const { cold, files } = await shadowed();
    const remove = cold.delete.bind(cold);
    cold.delete = () => Promise.reject(new FilesError("Provider", "cold down"));
    await expect(files.move("a.txt", "b.txt", { retries: 0 })).rejects.toThrow(
      /cold down/u
    );
    cold.delete = remove;
    await files.move("a.txt", "b.txt");
    expect(await files.download("b.txt").then((f) => f.text())).toBe("current");
  });

  test("a copy leaves the source where it is", async () => {
    const { cold, files, hot } = await shadowed();
    await files.copy("a.txt", "b.txt");
    expect(hot.has("a.txt")).toBe(true);
    expect(cold.has("a.txt")).toBe(true);
  });

  test("a copy or move of a key onto itself doesn't change its tier", async () => {
    const { cold, files, hot } = harness(sizeRoute, { fallback: true });
    await files.upload("big.txt", big);
    await files.move("big.txt", "big.txt");
    await files.copy("big.txt", "big.txt");
    expect(cold.has("big.txt")).toBe(true);
    expect(hot.has("big.txt")).toBe(false);
  });
});

describe("tiering — merged listing", () => {
  test("merges both tiers, sorted by key", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("b.txt", "1");
    await files.upload("a.txt", "2");
    await files.upload("cold/z.txt", "3");

    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["a.txt", "b.txt", "cold/z.txt"]);
  });

  test("a cold key that sorts before a hot one is interleaved into place", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("d.txt", "1");
    await files.upload("cold/a.txt", "2");

    const { items } = await files.list();
    expect(items.map((f) => f.key)).toEqual(["cold/a.txt", "d.txt"]);
  });

  test("paginates the two tiers independently to exhaustion", async () => {
    const hot = pagedAdapter();
    const cold = pagedAdapter();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    // Two hot items, one cold item.
    await files.upload("a.txt", "1");
    await files.upload("b.txt", "2");
    await files.upload("cold/z.txt", "3");

    const keys: string[] = [];

    for await (const file of files.listAll()) {
      keys.push(file.key);
    }

    expect(keys.toSorted()).toEqual(["a.txt", "b.txt", "cold/z.txt"]);
  });

  test("merges delimiter prefixes from both tiers", async () => {
    const hot = fakeAdapter({ supportsDelimiter: true });
    const cold = fakeAdapter({ supportsDelimiter: true });

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    await files.upload("photos/x.jpg", "1");
    await files.upload("cold/docs/y.pdf", "2");

    const result = await files.list({ delimiter: "/" });
    expect(result.prefixes).toEqual(["cold/", "photos/"]);
  });

  test("an undecodable cursor throws instead of silently restarting", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("a.txt", "1");
    await files.upload("cold/b.txt", "2");

    // A silent restart would re-emit the whole listing as duplicates.
    await expect(files.list({ cursor: "not-json" })).rejects.toThrow(
      /invalid list cursor/u
    );
    await expect(files.list({ cursor: "123" })).rejects.toThrow(
      /invalid list cursor/u
    );
  });

  test("a key present in both tiers is emitted exactly once across pages", async () => {
    // Hot holds k1..k9 plus k5; cold holds only k5 (a stale shadow — exactly
    // the state fallback mode anticipates after a crash mid-eviction). With
    // one-item pages, the per-page "hot wins" dedup can't see the collision:
    // cold's k5 arrives on page 1, hot's k5 only on page 5.
    const hot = pagedAdapter();
    const cold = pagedAdapter();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9]) {
      // eslint-disable-next-line no-await-in-loop -- seeds a fixed per-page order the merge assertion depends on
      await hot.upload(`k${n}`, `hot-${n}`);
    }

    await cold.upload("k5", "cold-5");

    const keys: string[] = [];

    for await (const file of files.listAll()) {
      keys.push(file.key);
    }

    expect(keys).toEqual([
      "k1",
      "k2",
      "k3",
      "k4",
      "k5",
      "k6",
      "k7",
      "k8",
      "k9",
    ]);
  });

  test("paginated delimiter listing emits each prefix exactly once", async () => {
    const hot = pagedAdapter({ supportsDelimiter: true });
    const cold = pagedAdapter({ supportsDelimiter: true });

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    // "docs/" exists in both tiers, so it surfaces from both streams.
    await hot.upload("docs/a.txt", "1");
    await hot.upload("pics/b.jpg", "2");
    await cold.upload("docs/c.txt", "3");
    await cold.upload("zzz.txt", "4");

    const prefixes: string[] = [];
    const keys: string[] = [];
    let cursor: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop -- pagination follows the previous page's cursor
      const page = await files.list({
        delimiter: "/",
        ...(cursor !== undefined && { cursor }),
      });

      prefixes.push(...(page.prefixes ?? []));
      keys.push(...page.items.map((f) => f.key));
      ({ cursor } = page);
    } while (cursor !== undefined);

    expect(prefixes).toEqual(["docs/", "pics/"]);
    expect(keys).toEqual(["zzz.txt"]);
  });

  test("pages mixing files and folders bound the merge by their highest entry", async () => {
    // Two-entry pages: one tier's first page ends on a folder (`docs/` after
    // `a.txt`), the other's on a file (`e.txt` after `d/`), so the merge bound
    // comes from whichever entry sorts last on each page.
    const hot = twoPerPage();
    const cold = twoPerPage();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    await hot.upload("a.txt", "1");
    await hot.upload("docs/x.txt", "2");
    await hot.upload("zz.txt", "3");
    await cold.upload("d/y.txt", "4");
    await cold.upload("e.txt", "5");
    await cold.upload("zzz.txt", "6");

    const prefixes: string[] = [];
    const keys: string[] = [];
    let cursor: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop -- pagination follows the previous page's cursor
      const page = await files.list({
        delimiter: "/",
        ...(cursor !== undefined && { cursor }),
      });

      prefixes.push(...(page.prefixes ?? []));
      keys.push(...page.items.map((f) => f.key));
      ({ cursor } = page);
    } while (cursor !== undefined);

    expect(prefixes.toSorted()).toEqual(["d/", "docs/"]);
    expect(keys.toSorted()).toEqual(["a.txt", "e.txt", "zz.txt", "zzz.txt"]);
  });

  test("an empty page with a continuation holds the merge until it advances", async () => {
    // The hot tier stutters: its first page is empty but carries a cursor, so
    // its coverage is unknowable and nothing can safely be emitted that round.
    const inner = fakeAdapter();
    let stuttered = false;

    const hot: Adapter = {
      ...inner,
      list(o?: ListOptions): Promise<ListResult> {
        if (!stuttered && o?.cursor === undefined) {
          stuttered = true;

          return Promise.resolve({ cursor: "real-start", items: [] });
        }

        const cursor = o?.cursor === "real-start" ? undefined : o?.cursor;

        return inner.list({ ...o, cursor, limit: 1 });
      },
    };

    const cold = pagedAdapter();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    await inner.upload("a.txt", "1");
    await inner.upload("b.txt", "2");
    await cold.upload("b.txt", "stale-shadow");
    await cold.upload("c.txt", "3");

    const keys: string[] = [];

    for await (const file of files.listAll()) {
      keys.push(file.key);
    }

    expect(keys).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  test("a tier that drains early still dedups against later pages", async () => {
    // Cold drains on its first page having emitted k9; hot reaches k9 pages
    // later. The held-back re-fetch (skip) must keep cold's k9 from being
    // emitted again — and hot's k9 must not duplicate it either.
    const hot = pagedAdapter();
    const cold = pagedAdapter();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    for (const n of [1, 2, 3, 4, 5, 9]) {
      // eslint-disable-next-line no-await-in-loop -- seeds a fixed per-page order the merge assertion depends on
      await hot.upload(`k${n}`, `hot-${n}`);
    }

    await cold.upload("k9", "cold-9");

    const keys: string[] = [];

    for await (const file of files.listAll()) {
      keys.push(file.key);
    }

    expect(keys).toEqual(["k1", "k2", "k3", "k4", "k5", "k9"]);
  });
});

describe("tiering — size routing with fallback", () => {
  const big = "x".repeat(50);

  test("routes by declared body size", async () => {
    const { files, hot, cold } = harness(sizeRoute, { fallback: true });
    await files.upload("small.txt", "tiny");
    await files.upload("big.txt", big);
    expect(hot.has("small.txt")).toBe(true);
    expect(cold.has("big.txt")).toBe(true);
  });

  test("measures Blob, ArrayBuffer, and typed-array bodies", async () => {
    const { files, cold, hot } = harness(sizeRoute, { fallback: true });
    await files.upload("blob.bin", new Blob([big]));
    await files.upload("buffer.bin", new TextEncoder().encode(big).buffer);
    await files.upload("view.bin", new TextEncoder().encode(big));
    expect(cold.has("blob.bin")).toBe(true);
    expect(cold.has("buffer.bin")).toBe(true);
    expect(cold.has("view.bin")).toBe(true);
    // A stream has no declared length, so it routes to hot.
    await files.upload(
      "stream.bin",
      new Blob([big]).stream() as ReadableStream<Uint8Array>
    );
    expect(hot.has("stream.bin")).toBe(true);
  });

  test("reads fall through to the other tier on a miss", async () => {
    const { files } = harness(sizeRoute, { fallback: true });
    // Routes to cold (50 bytes); a sizeless read guesses hot, misses, then
    // falls through to cold.
    await files.upload("big.txt", big);
    expect(await files.download("big.txt").then((f) => f.text())).toBe(big);
    expect(await files.head("big.txt")).toMatchObject({ key: "big.txt" });
    expect(await files.url("big.txt")).toContain("big.txt");
    expect(await files.exists("big.txt")).toBe(true);
  });

  test("url signs against the tier that holds the key, even for presigners", async () => {
    // Presigning adapters mint a URL without checking the object exists, so
    // a read-through never misses: without a locate, a cold object would get
    // a dead hot-tier link.
    const hot = fakeAdapter();
    const cold = fakeAdapter();

    const files = createFiles({
      adapter: presigning("hot", hot),
      plugins: [
        tiering({
          cold: presigning("cold", cold),
          fallback: true,
          route: sizeRoute,
        }),
      ],
    });

    // Size-routed cold on upload; a sizeless url() decision would guess hot.
    await files.upload("big.txt", big);
    expect(await files.url("big.txt")).toBe("https://cold.example/big.txt");
    await files.upload("small.txt", "tiny");
    expect(await files.url("small.txt")).toBe("https://hot.example/small.txt");
    // Moved by tier(): now lives cold.
    await files.tier("small.txt", "cold");
    expect(await files.url("small.txt")).toBe("https://cold.example/small.txt");
    // Held by neither tier: signs against the routed tier, as before.
    expect(await files.url("ghost.txt")).toBe("https://hot.example/ghost.txt");
  });

  test("a re-upload that flips tiers evicts the stale copy", async () => {
    const { files, hot, cold } = harness(sizeRoute, { fallback: true });
    // Small body → hot.
    await files.upload("k", "tiny");
    expect(hot.has("k")).toBe(true);
    // Large body → cold, evicting the hot copy.
    await files.upload("k", big);
    expect(hot.has("k")).toBe(false);
    expect(cold.has("k")).toBe(true);
    expect(await files.download("k").then((f) => f.text())).toBe(big);
  });

  test("delete removes the key from both tiers", async () => {
    const { files, hot, cold } = harness(sizeRoute, { fallback: true });
    // Routes to cold (50 bytes).
    await files.upload("big.txt", big);
    await files.delete("big.txt");
    expect(cold.has("big.txt")).toBe(false);
    expect(hot.has("big.txt")).toBe(false);
  });

  test("a non-NotFound error is not swallowed by fallback", async () => {
    // The guessed tier for a sizeless read is hot; a non-NotFound error there
    // must propagate rather than fall through to cold.
    const hot = fakeAdapter();

    const files = createFiles({
      adapter: {
        ...hot,
        download() {
          return Promise.reject(new Error("boom"));
        },
      },
      plugins: [
        tiering({ cold: fakeAdapter(), fallback: true, route: sizeRoute }),
      ],
    });

    await files.upload("k", "tiny");
    await expect(files.download("k")).rejects.toThrow(/boom/u);
  });
});

const readK = async (files: Files): Promise<string> => {
  const file = await files.download("k");

  return await file.text();
};

/** `k` in `from`, rewritten by `during` once tier() has copied it across. */
const tierDuring = async (
  from: "hot" | "cold",
  during: (source: FakeAdapter) => Promise<unknown>
) => {
  const hot = fakeAdapter();
  const cold = fakeAdapter();
  const [source, target] = from === "hot" ? [hot, cold] : [cold, hot];
  const upload = target.upload.bind(target);

  target.upload = async (key, body, opts) => {
    const result = await upload(key, body, opts);
    await during(source);

    return result;
  };

  const files = createFiles({
    adapter: hot,
    plugins: [tiering({ cold, fallback: true, route: sizeRoute })],
  });

  await source.upload("k", "old");
  const moving = files.tier("k", from === "hot" ? "cold" : "hot");
  await expect(moving).rejects.toMatchObject({ code: "Conflict" });

  return { cold, files, hot };
};

describe("tiering — writes to one key that overlap", () => {
  const big = "x".repeat(50);

  /** Two uploads to `k`, one per tier, that both land before either returns. */
  const overlap = async (before?: string) => {
    const landed = Promise.withResolvers<null>();
    let uploads = 0;

    const together = (base: FakeAdapter): FakeAdapter => ({
      ...base,
      async upload(key, body, opts) {
        const result = await base.upload(key, body, opts);
        uploads += 1;

        if (uploads === 2) {
          landed.resolve(null);
        }

        await landed.promise;

        return result;
      },
    });

    const hot = fakeAdapter();
    const cold = fakeAdapter();

    if (before !== undefined) {
      await hot.upload("k", before);
    }

    const files = createFiles({
      adapter: together(hot),
      plugins: [
        tiering({ cold: together(cold), fallback: true, route: sizeRoute }),
      ],
    });

    await Promise.all([files.upload("k", "tiny"), files.upload("k", big)]);

    return { cold, files, hot };
  };

  test.each([
    ["a new key", undefined],
    ["an existing key", "old"],
  ])("two uploads to %s don't delete each other", async (_name, before) => {
    const { files } = await overlap(before);
    expect(await readK(files)).toBe("tiny");
  });

  test("the copy left in the other tier never wins a later read", async () => {
    const hotLast = await overlap();
    await hotLast.files.upload("k", "newer");
    expect(await readK(hotLast.files)).toBe("newer");
    expect(hotLast.cold.has("k")).toBe(false);

    const coldLast = await overlap();
    const bigger = "y".repeat(60);
    await coldLast.files.upload("k", bigger);
    expect(await readK(coldLast.files)).toBe(bigger);
    expect(coldLast.hot.has("k")).toBe(false);
  });

  test("the copy left in the other tier doesn't come back", async () => {
    const deleted = await overlap();
    await deleted.files.delete("k");
    expect(await deleted.files.exists("k")).toBe(false);

    const moved = await overlap();
    await moved.files.move("k", "k2");
    expect(await moved.files.exists("k")).toBe(false);
  });

  test("an upload stores nothing when the other tier can't be checked", async () => {
    const hot = fakeAdapter();
    const cold = fakeAdapter();
    cold.head = () =>
      Promise.reject(new FilesError("Provider", "the cold tier is down"));

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, fallback: true, route: sizeRoute })],
    });

    await expect(files.upload("k", "tiny")).rejects.toMatchObject({
      code: "Provider",
    });
    expect(hot.has("k")).toBe(false);
  });

  test("an upload that finds its own copy evicted fails", async () => {
    const hot = fakeAdapter();
    const cold = fakeAdapter();

    const files = createFiles({
      adapter: {
        ...hot,
        async delete(key, opts) {
          await hot.delete(key, opts);
          // An overlapping upload to the hot tier evicts this one's copy.
          await cold.delete(key, opts);
        },
      },
      plugins: [tiering({ cold, fallback: true, route: sizeRoute })],
    });

    await hot.upload("k", "old");
    await expect(files.upload("k", big)).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("tier() keeps an object uploaded while it was moving", async () => {
    const { files } = await tierDuring("hot", (hot) => hot.upload("k", "new"));
    expect(await readK(files)).toBe("new");
  });

  test("tier() to the routed tier doesn't hide the new object", async () => {
    const { files, hot } = await tierDuring("cold", (cold) =>
      cold.upload("k", "new")
    );

    expect(await readK(files)).toBe("new");
    expect(hot.has("k")).toBe(false);
  });

  test("tier() fails when the object is deleted while it was moving", async () => {
    const { cold } = await tierDuring("hot", (hot) => hot.delete("k"));
    expect(cold.has("k")).toBe(true);
  });
});

describe("tiering — tier() / tierOf()", () => {
  test("tierOf reports the holding tier, or undefined", async () => {
    const { files } = harness(prefixRoute);
    await files.upload("a.txt", "1");
    await files.upload("cold/b.txt", "2");
    expect(await files.tierOf("a.txt")).toBe("hot");
    expect(await files.tierOf("cold/b.txt")).toBe("cold");
    expect(await files.tierOf("ghost")).toBeUndefined();
  });

  test("tier() moves an object across tiers and stays readable", async () => {
    const { files, hot, cold } = harness(sizeRoute, { fallback: true });
    // Small body → hot.
    await files.upload("k", "tiny");
    await files.tier("k", "cold");
    expect(hot.has("k")).toBe(false);
    expect(cold.has("k")).toBe(true);
    // Still found via the fallback read.
    expect(await files.download("k").then((f) => f.text())).toBe("tiny");
  });

  test("tier() streams the source across tiers", async () => {
    const { files, hot } = harness(prefixRoute, { fallback: true });
    await files.upload("k", "payload");
    const seen: (DownloadOptions | undefined)[] = [];
    const original = hot.download.bind(hot);
    hot.download = (key, opts) => {
      seen.push(opts);

      return original(key, opts);
    };

    await files.tier("k", "cold");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.as).toBe("stream");
    expect(await files.download("k").then((f) => f.text())).toBe("payload");
  });

  test("tier() refuses a target that isn't a tier, leaving the object alone", async () => {
    const { files, cold } = harness(prefixRoute, { fallback: true });
    await files.upload("cold/a.txt", "keep me");
    // An untyped caller (a request body, a CLI flag). Read as "not hot", this
    // would copy the cold object onto itself and then delete it.
    const target = "warm" as unknown as "cold";
    await expect(files.tier("cold/a.txt", target)).rejects.toMatchObject({
      code: "Invalid",
    });
    expect(cold.has("cold/a.txt")).toBe(true);
    expect(await files.download("cold/a.txt").then((f) => f.text())).toBe(
      "keep me"
    );
  });

  test("tier() to the current tier is a no-op", async () => {
    const { files, hot } = harness(prefixRoute);
    await files.upload("a.txt", "1");
    await files.tier("a.txt", "hot");
    expect(hot.has("a.txt")).toBe(true);
  });

  test("tier() refuses to move data on a read-only instance", async () => {
    const { files, hot, cold } = harness(prefixRoute, { fallback: true });
    await files.upload("a.txt", "1");
    const view = files.readonly() as Harness["files"];
    await expect(view.tier("a.txt", "cold")).rejects.toMatchObject({
      code: "ReadOnly",
      message: "Cannot call tier() on a read-only Files instance.",
    });
    expect(hot.has("a.txt")).toBe(true);
    expect(cold.has("a.txt")).toBe(false);
    // Reporting a tier is a read, so it still works on the view.
    expect(await view.tierOf("a.txt")).toBe("hot");
  });

  test("tier() throws when nothing is stored", async () => {
    const { files } = harness(prefixRoute);
    await expect(files.tier("ghost", "cold")).rejects.toThrow(
      /nothing stored for "ghost"/u
    );
  });

  test("tierOf()/tier() honor the instance prefix", async () => {
    const hot = fakeAdapter();
    const cold = fakeAdapter();

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, route: prefixRoute })],
      prefix: "tenant1",
    }) as Harness["files"];

    // The wrap path stores under "tenant1/doc.txt" on the hot adapter.
    await files.upload("doc.txt", "hello");
    expect(await files.exists("doc.txt")).toBe(true);
    // The extend path must address the same prefixed hot-tier key.
    expect(await files.tierOf("doc.txt")).toBe("hot");

    await files.tier("doc.txt", "cold");
    expect(hot.has("tenant1/doc.txt")).toBe(false);
    // The cold tier receives caller-facing keys (no prefix) by design.
    expect(cold.has("doc.txt")).toBe(true);
  });
});

/** A cold adapter whose download hangs until the signal aborts. */
const hangingCold = (): Adapter => ({
  ...fakeAdapter(),
  download: (_key, opts) =>
    // oxlint-disable-next-line promise/avoid-new -- hang-until-abort needs callback interop.
    new Promise((_resolve, reject) => {
      opts?.signal?.addEventListener("abort", () =>
        reject(opts.signal?.reason)
      );
    }),
});

describe("tiering — instance defaults reach the cold tier", () => {
  test("the instance timeout cuts off a hung cold read", async () => {
    const files = createFiles({
      adapter: fakeAdapter(),
      plugins: [tiering({ cold: hangingCold(), route: () => "cold" })],
      timeout: 20,
    });

    // The cold tier's internal Files must inherit the constructor timeout, or
    // a hung cold backend stalls the operation forever.
    const err = await files.download("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).timedOut).toBe(true);
  });

  test("the instance timeout reaches tier() streaming from the cold tier", async () => {
    const cold = hangingCold();

    const files = createFiles({
      adapter: fakeAdapter(),
      plugins: [tiering({ cold, route: () => "cold" })],
      timeout: 20,
    }) as Harness["files"];

    await cold.upload("a.txt", "x");

    // tier() reads through the extend-built runners, which must carry the
    // defaults just like the wrap path does.
    const err = await files
      .tier("a.txt", "hot")
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).timedOut).toBe(true);
  });
});

describe("tiering — per-call options reach a cross-tier copy", () => {
  test("a per-call timeout cuts off a hung upload to the destination tier", async () => {
    const cold: Adapter = {
      ...fakeAdapter(),
      upload: (_key, _body, opts) =>
        // oxlint-disable-next-line promise/avoid-new -- hang-until-abort needs callback interop.
        new Promise((_resolve, reject) => {
          opts?.signal?.addEventListener("abort", () =>
            reject(opts.signal?.reason)
          );
        }),
    };

    const files = createFiles({
      adapter: fakeAdapter(),
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    await files.upload("a.txt", "hot bytes");

    // The copy's own `timeout` must govern the upload leg too, not just the
    // source read — otherwise the call hangs on the cold tier forever.
    const err = await files
      .copy("a.txt", "cold/a.txt", { timeout: 20 })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).timedOut).toBe(true);
  });

  test("a fallback copy threads its options into the destination eviction", async () => {
    const seen: (number | undefined)[] = [];
    const cold = fakeAdapter();
    const hot = fakeAdapter();

    const files = createFiles({
      adapter: {
        ...hot,
        delete: (key, opts) => {
          seen.push(opts?.signal === undefined ? undefined : 1);

          return hot.delete(key, opts);
        },
      },
      plugins: [tiering({ cold, fallback: true, route: prefixRoute })],
    });

    await files.upload("cold/a.txt", "x");
    await hot.upload("cold/b.txt", "stale");
    await files.copy("cold/a.txt", "cold/b.txt", { timeout: 5000 });
    // The stale-copy eviction on the hot tier ran under the call's timeout.
    expect(seen).toEqual([1]);
  });
});

// A hot tier whose `as: "stream"` download is a live body (an open provider
// response), recording when it's cancelled.
const liveHot = (): { adapter: Adapter; cancelled: () => number } => {
  const inner = fakeAdapter();
  let cancelled = 0;

  return {
    adapter: {
      ...inner,
      async download(key, opts) {
        const file = await inner.download(key, opts);
        const bytes = new Uint8Array(await file.arrayBuffer());

        const body = new ReadableStream<Uint8Array>(
          {
            cancel() {
              cancelled += 1;
            },
            pull(controller) {
              controller.enqueue(bytes);
            },
          },
          { highWaterMark: 0 }
        );

        return createStoredFile(
          { contentType: file.contentType, key, size: file.size },
          { factory: () => body, kind: "stream" }
        );
      },
    },
    cancelled: () => cancelled,
  };
};

describe("tiering — a failed cross-tier transfer releases the source", () => {
  test("the source body is cancelled when the destination refuses the upload", async () => {
    const hot = liveHot();

    const cold: Adapter = {
      ...fakeAdapter(),
      upload: () => Promise.reject(new FilesError("Provider", "cold is down")),
    };

    const files = createFiles({
      adapter: hot.adapter,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    await files.upload("a.txt", "hot bytes");
    await expect(
      files.copy("a.txt", "cold/a.txt", { retries: 0 })
    ).rejects.toThrow(/cold is down/u);
    // Left open, the unread source would pin its hot-tier connection.
    expect(hot.cancelled()).toBe(1);
  });

  test("a source the destination still holds is left to it", async () => {
    const hot = liveHot();

    const cold: Adapter = {
      ...fakeAdapter(),
      upload: (_key, body) => {
        // The adapter took the stream (and its lock) before failing.
        (body as ReadableStream<Uint8Array>).getReader();

        return Promise.reject(new FilesError("Provider", "cold is down"));
      },
    };

    const files = createFiles({
      adapter: hot.adapter,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    await files.upload("a.txt", "hot bytes");
    await expect(
      files.copy("a.txt", "cold/a.txt", { retries: 0 })
    ).rejects.toThrow(/cold is down/u);
    expect(hot.cancelled()).toBe(0);
  });
});

/**
 * A fake whose delete throws `NotFound` for a missing key, as GCS and Firebase
 * do — the core contract allows either that or a no-op.
 */
const strictDelete = (base: FakeAdapter): Adapter => ({
  ...base,
  delete: (key) =>
    base.has(key)
      ? base.delete(key)
      : Promise.reject(new FilesError("NotFound", `strict: ${key} not found`)),
});

const strictTiers = (route: TierRouter = sizeRoute) => {
  const hot = fakeAdapter();
  const cold = fakeAdapter();

  const files = createFiles({
    adapter: strictDelete(hot),
    plugins: [tiering({ cold: strictDelete(cold), fallback: true, route })],
  });

  return { cold, files, hot };
};

describe("tiering — fallback over tiers whose delete throws NotFound", () => {
  const big = "x".repeat(50);

  test("a first upload lands without the eviction failing it", async () => {
    const { cold, files, hot } = strictTiers();
    await files.upload("small.txt", "tiny");
    await files.upload("big.txt", big);
    expect(hot.has("small.txt")).toBe(true);
    expect(cold.has("big.txt")).toBe(true);
    // A tier flip still evicts the stale copy.
    await files.upload("small.txt", big);
    expect(hot.has("small.txt")).toBe(false);
    expect(cold.has("small.txt")).toBe(true);
  });

  test("delete removes a key from whichever tier holds it", async () => {
    const { cold, files, hot } = strictTiers();
    await files.upload("big.txt", big);
    await files.upload("small.txt", "tiny");
    await files.delete("big.txt");
    await files.delete("small.txt");
    expect(cold.has("big.txt")).toBe(false);
    expect(hot.has("small.txt")).toBe(false);
  });

  test("a delete of a key neither tier holds surfaces NotFound", async () => {
    const { files } = strictTiers();
    await expect(files.delete("ghost")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("a delete absent from both tiers stays a no-op when one tier no-ops", async () => {
    const files = createFiles({
      adapter: fakeAdapter(),
      plugins: [
        tiering({
          cold: strictDelete(fakeAdapter()),
          fallback: true,
          route: sizeRoute,
        }),
      ],
    });

    await files.delete("ghost");
  });

  test("a non-NotFound eviction failure still surfaces", async () => {
    const hot = fakeAdapter();

    const files = createFiles({
      adapter: {
        ...hot,
        delete: () => Promise.reject(new FilesError("Provider", "hot down")),
      },
      plugins: [
        tiering({ cold: fakeAdapter(), fallback: true, route: sizeRoute }),
      ],
    });

    await hot.upload("big.txt", "stale");
    await expect(files.upload("big.txt", big)).rejects.toThrow(/hot down/u);
  });

  test("copy and move land without the destination eviction failing them", async () => {
    const { cold, files, hot } = strictTiers();
    await files.upload("small.txt", "tiny");
    await files.upload("big.txt", big);
    await files.copy("small.txt", "small-copy.txt");
    await files.copy("big.txt", "big-copy.txt");
    await files.move("big-copy.txt", "big-moved.txt");
    expect(hot.has("small-copy.txt")).toBe(true);
    expect(cold.has("big-copy.txt")).toBe(false);
    expect(
      await files.download("big-moved.txt").then((file) => file.text())
    ).toBe(big);
  });
});

describe("tiering — copy with a missing source under fallback", () => {
  test("surfaces the provider NotFound", async () => {
    const { files } = harness(sizeRoute, { fallback: true });
    // locate() finds nothing, so the routed-tier copy throws the fake's NotFound.
    await expect(files.copy("ghost", "dest")).rejects.toThrow(/not found/u);
  });
});

describe("tiering — capabilities", () => {
  test("stops advertising the conditional primitives it vetoes", () => {
    const adapter: Adapter = {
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
    };

    expect(createFiles({ adapter }).capabilities.conditional.create).toBe(true);

    const files = createFiles({
      adapter,
      plugins: [tiering({ cold: fakeAdapter(), route: prefixRoute })],
    });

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
  });
});

/** A fake whose copies run server-side. */
const serverSide = (): Adapter =>
  withCapabilities(fakeAdapter(), { serverSideCopy: true });

/** A provider event for `key`, as `files-sdk/events` hands it to a plugin. */
const event = (key: string): FileEvent => ({
  id: key,
  key,
  provider: "memory",
  raw: null,
  source: "provider",
  time: 0,
  type: "created",
});

describe("tiering — capabilities across tiers", () => {
  test("advertises only what both tiers can do", () => {
    const hot = fakeAdapter({ supportsDelimiter: true, supportsRange: true });

    const cold = withCapabilities(fakeAdapter(), {
      cacheControl: false,
      signedUrl: { expiry: "provider", supported: true },
    });

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    const caps = files.capabilities;
    expect(caps.delimiter).toBe(false);
    expect(caps.rangeRead).toBe(false);
    expect(caps.cacheControl).toBe(false);
    expect(caps.metadata).toBe(true);
    expect(caps.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "provider",
      supported: true,
    });
  });

  test("refuses an option the cold tier can't honor, even on hot-routed keys", async () => {
    const hot = fakeAdapter({ supportsDelimiter: true, supportsRange: true });
    await hot.upload("a.txt", "hello");

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold: fakeAdapter(), route: prefixRoute })],
    });

    await expect(files.list({ delimiter: "/" })).rejects.toMatchObject({
      code: "Unsupported",
      message:
        'directory-style listing (delimiter) is not supported by the "tiering" plugin',
    });
    await expect(
      files.download("a.txt", { range: { end: 1, start: 0 } })
    ).rejects.toMatchObject({ code: "Unsupported" });
  });

  test("narrows delimiter support to the weaker tier", async () => {
    const hot = fakeAdapter({ supportsDelimiter: true });

    const cold = withCapabilities(fakeAdapter({ supportsDelimiter: true }), {
      delimiter: "slash",
    });

    const files = createFiles({
      adapter: hot,
      plugins: [tiering({ cold, route: prefixRoute })],
    });

    expect(files.capabilities.delimiter).toBe("slash");
    await files.upload("photos/x.jpg", "1");
    const listed = await files.list({ delimiter: "/" });
    expect(listed.prefixes).toEqual(["photos/"]);
    await expect(files.list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  test("never reports copies as server-side (a cross-tier copy streams)", () => {
    const files = createFiles({
      adapter: serverSide(),
      plugins: [tiering({ cold: serverSide(), route: prefixRoute })],
    });

    expect(files.capabilities.serverSideCopy).toBe(false);
  });

  test("keeps the hot tier's event format, and reports none under fallback", () => {
    const deterministic = createFiles({
      adapter: memory(),
      plugins: [tiering({ cold: memory(), route: prefixRoute })],
    });

    expect(deterministic.capabilities.events).toEqual({ format: "memory" });

    const discoverable = createFiles({
      adapter: memory(),
      plugins: [
        tiering({ cold: memory(), fallback: true, route: prefixRoute }),
      ],
    });

    expect(discoverable.capabilities.events).toBe(false);
  });

  test("maps provider events onto hot-routed keys, and refuses them under fallback", () => {
    const { event: hook } = tiering({ cold: memory(), route: prefixRoute });
    expect(hook?.(event("a.txt"))).toEqual(event("a.txt"));
    expect(hook?.(event("cold/a.txt"))).toBeNull();

    const fallback = tiering({
      cold: memory(),
      fallback: true,
      route: prefixRoute,
    });

    expect(() => fallback.event?.(event("a.txt"))).toThrow(
      expect.objectContaining({ code: "Unsupported" })
    );
  });
});

describe("tiering — conditional policy", () => {
  test("rejects every conditional primitive before touching either tier", async () => {
    const plugin = tiering({ cold: fakeAdapter(), route: prefixRoute });
    const { wrap } = plugin;

    if (!wrap) {
      throw new Error("tiering wrap missing");
    }

    let nextCalls = 0;

    const next = (() => {
      nextCalls += 1;

      return Promise.resolve();
    }) as PluginNext;

    const operations: ConditionalFilesOperation[] = [
      { body: "x", key: "a.txt", kind: "upload", mode: "create" },
      {
        body: "x",
        etag: "etag-1",
        key: "a.txt",
        kind: "upload",
        mode: "replace",
      },
      {
        etag: "etag-1",
        key: "a.txt",
        kind: "download",
        mode: "exact",
      },
      { etag: "etag-1", key: "a.txt", kind: "delete", mode: "match" },
      {
        destination: { type: "create" },
        from: "a.txt",
        kind: "copy",
        mode: "conditional",
        source: { etag: "etag-1" },
        to: "b.txt",
      },
    ];

    for (const operation of operations) {
      // eslint-disable-next-line no-await-in-loop -- each rejected operation must be inspected independently
      const failure = await Promise.resolve()
        .then(() => wrap(operation, next))
        .catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(FilesError);
      expect((failure as FilesError).permanent).toBe(true);
      expect((failure as Error).message).toMatch(/native compare-and-set/u);
    }

    expect(nextCalls).toBe(0);
  });
});
