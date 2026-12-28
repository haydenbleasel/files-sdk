import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  parseDependents,
  PEERS,
  recordSnapshot,
  report,
} from "../scripts/download-history";
import type { Snapshot } from "../scripts/download-history";

const DEPENDENTS = `
  <a class="btn-link selected"><svg></svg>
    1,088
    Repositories</a>
  <a class="btn-link"><svg></svg>
    51
    Packages</a>
  <p>Repositories that depend on files-sdk</p>`;

const RANGE = {
  downloads: [
    { day: "2026-12-20", downloads: 60 },
    { day: "2026-12-21", downloads: 40 },
  ],
  end: "2026-12-26",
  start: "2026-12-20",
};

type Route = () => Response;

const routes = (overrides: Record<string, Route> = {}) => {
  const calls: string[] = [];
  const waits: number[] = [];

  const table: Record<string, Route> = {
    "/downloads/point/": () => Response.json({ downloads: 110 }),
    "/downloads/range/": () => Response.json(RANGE),
    "/network/dependents": () => new Response(DEPENDENTS),
    "/versions/": () =>
      Response.json({ downloads: { "3.2.1": 30, "3.3.0": 70 } }),
    "api.github.com": () => Response.json({ stargazers_count: 1627 }),
    ...overrides,
  };

  return {
    calls,
    fetch: (url: string) => {
      calls.push(url);
      const match = Object.entries(table).find(([part]) => url.includes(part));

      return Promise.resolve(match?.[1]() ?? new Response("", { status: 404 }));
    },
    sleep: (ms: number) => {
      waits.push(ms);

      return Promise.resolve();
    },
    waits,
  };
};

const offline = (): never => {
  throw new TypeError("Unable to connect");
};

const snapshot = (overrides: Partial<Snapshot> = {}): Snapshot => ({
  dependents: { packages: 51, repositories: 88 },
  end: "2026-12-19",
  peers: Object.fromEntries(PEERS.map((peer) => [peer, 100])),
  stars: 1625,
  start: "2026-12-13",
  total: 200,
  versions: { "3.2.1": 180, "3.2.2": 20 },
  ...overrides,
});

describe("download history", () => {
  let dir = "";
  let file = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "download-history-"));
    file = path.join(dir, "downloads.jsonl");
  });

  afterEach(async () => {
    await rm(dir, { force: true, recursive: true });
  });

  const saved = async (): Promise<Snapshot[]> => {
    const text = await readFile(file, "utf-8");

    return text
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
  };

  test("saves the first snapshot", async () => {
    const summary = await recordSnapshot({ ...routes(), file });

    expect(await saved()).toEqual([
      {
        dependents: { packages: 51, repositories: 1088 },
        end: "2026-12-26",
        peers: Object.fromEntries(PEERS.map((peer) => [peer, 110])),
        stars: 1627,
        start: "2026-12-20",
        total: 100,
        versions: { "3.2.1": 30, "3.3.0": 70 },
      },
    ]);

    expect(summary).toContain("- Downloads: 100");
    expect(summary).toContain("First snapshot");
  });

  test("compares a new week with the one before", async () => {
    await Bun.write(file, `${JSON.stringify(snapshot())}\n`);

    const summary = await recordSnapshot({ ...routes(), file });

    expect(await saved()).toHaveLength(2);
    expect(summary).toContain("### Since 2026-12-13 to 2026-12-19");
    expect(summary).toContain("- Downloads: -100 (-50%)");
    expect(summary).toContain("- Median of 8 other packages: +10%");
    expect(summary).toContain("- Stars: +2");

    // Largest change first, including a version that dropped to nothing.
    expect(summary.split("\n").slice(-3)).toEqual([
      "| 3.2.1 | 30 | -150 |",
      "| 3.3.0 | 70 | +70 |",
      "| 3.2.2 | 0 | -20 |",
    ]);
  });

  test("does not save the same week twice", async () => {
    await Bun.write(file, `${JSON.stringify(snapshot())}\n`);
    const first = await recordSnapshot({ ...routes(), file });
    const second = await recordSnapshot({ ...routes(), file });

    expect(await saved()).toHaveLength(2);
    expect(second).toBe(first);
  });

  test("refuses a week npm hasn't finished counting", async () => {
    const partial = {
      ...RANGE,
      downloads: [...RANGE.downloads, { day: "2026-12-26", downloads: 0 }],
    };

    const api = routes({ "/downloads/range/": () => Response.json(partial) });

    await expect(recordSnapshot({ ...api, file })).rejects.toThrow(
      "npm has no downloads for 2026-12-26 yet"
    );
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test("retries a failed request, then gives up", async () => {
    let failures = 1;

    const flaky = routes({
      "/versions/": () => {
        failures -= 1;

        return failures < 0
          ? Response.json({ downloads: { "3.3.0": 100 } })
          : new Response("", { status: 429 });
      },
    });

    await recordSnapshot({ ...flaky, file });
    expect(flaky.waits).toEqual([2000]);

    const down = routes({
      "/versions/": () => new Response("", { status: 503 }),
    });

    await expect(recordSnapshot({ ...down, file })).rejects.toThrow(
      "/versions/files-sdk/last-week answered 503"
    );
    expect(down.waits).toEqual([2000, 4000]);
  });

  test("retries a request that never got an answer", async () => {
    let failures = 1;

    const flaky = routes({
      "/versions/": () => {
        failures -= 1;

        return failures < 0
          ? Response.json({ downloads: { "3.3.0": 100 } })
          : offline();
      },
    });

    await recordSnapshot({ ...flaky, file });
    expect(flaky.waits).toEqual([2000]);

    const down = routes({ "/versions/": offline });

    await expect(recordSnapshot({ ...down, file })).rejects.toThrow(
      "/versions/files-sdk/last-week couldn't be reached"
    );
    expect(down.waits).toEqual([2000, 4000]);
  });

  test("keeps the npm numbers when GitHub can't be read", async () => {
    const api = routes({
      "/network/dependents": () => new Response("", { status: 500 }),
      "api.github.com": () => new Response("", { status: 403 }),
    });

    await Bun.write(file, `${JSON.stringify(snapshot())}\n`);
    const summary = await recordSnapshot({ ...api, file });
    const [, latest] = await saved();

    expect(latest).toMatchObject({ dependents: null, stars: null, total: 100 });
    expect(summary).toContain("- Stars: GitHub couldn't be read");
    expect(summary).toContain("- Dependents: GitHub couldn't be read");
    expect(summary).not.toContain("- Stars: +");
  });

  test("fails when the snapshot can't be saved", async () => {
    await expect(recordSnapshot({ ...routes(), file: dir })).rejects.toThrow();
  });

  test("reads nothing from a page without the counts", () => {
    expect(parseDependents("<p>Repositories that depend on it</p>")).toBeNull();
  });

  test("handles peers that are missing from the older snapshot", () => {
    const current = snapshot({ peers: { a: 100, b: 130, c: 5 } });

    expect(report(current, snapshot({ peers: { a: 100, b: 100 } }))).toContain(
      "other packages: +15%"
    );
    expect(report(current, snapshot({ peers: {} }))).toContain(
      "other packages: unknown"
    );
  });
});
