import { appendFile } from "node:fs/promises";

import { z } from "zod";

// npm only serves per-version downloads for the last 7 days, and GitHub only
// shows today's dependent counts, so neither can be looked up afterwards. This
// keeps a snapshot of both, one JSON object per line, and compares the two
// newest so a drop can be traced to the versions behind it.

const PACKAGE = "files-sdk";
const REPOSITORY = "haydenbleasel/files-sdk";
const ATTEMPTS = 3;
const MOVERS = 8;
const UNREAD = "GitHub couldn't be read";

/** Packages whose median change says how npm as a whole moved that week. */
export const PEERS = [
  "@aws-sdk/client-s3",
  "@supabase/storage-js",
  "@vercel/blob",
  "better-auth",
  "drizzle-orm",
  "hono",
  "unstorage",
  "uploadthing",
] as const;

const count = z.number().int().nonnegative();

const rangeSchema = z.object({
  downloads: z.array(z.object({ day: z.string(), downloads: count })).min(1),
  end: z.string(),
  start: z.string(),
});

const pointSchema = z.object({ downloads: count });
const versionsSchema = z.object({ downloads: z.record(z.string(), count) });
const repositorySchema = z.object({ stargazers_count: count });

const snapshotSchema = z.object({
  /** `null` when GitHub couldn't be read. The same goes for `stars`. */
  dependents: z.object({ packages: count, repositories: count }).nullable(),
  end: z.string(),
  peers: z.record(z.string(), count),
  stars: count.nullable(),
  start: z.string(),
  total: count,
  versions: z.record(z.string(), count),
});

export type Snapshot = z.infer<typeof snapshotSchema>;

export interface RecordOptions {
  /** The JSON Lines file to append to. Created when missing. */
  file: string;
  fetch: (url: string) => Promise<Response>;
  /** Waits between attempts at a failed request. */
  sleep: (ms: number) => Promise<void>;
}

const get = async (
  url: string,
  { fetch, sleep }: Pick<RecordOptions, "fetch" | "sleep">
): Promise<Response> => {
  let failure: Error | undefined;

  for (let attempt = 1; attempt <= ATTEMPTS; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- each attempt depends on the one before failing
      const response = await fetch(url);

      if (response.ok) {
        return response;
      }

      failure = new Error(`${url} answered ${response.status}`);
    } catch (error) {
      failure = new Error(`${url} couldn't be reached`, { cause: error });
    }

    if (attempt < ATTEMPTS) {
      // oxlint-disable-next-line no-await-in-loop -- the wait is the point
      await sleep(attempt * 2000);
    }
  }

  throw failure;
};

const parseCount = (html: string, label: string): number | undefined => {
  const match = new RegExp(`([\\d,]+)\\s+${label}\\b`, "u").exec(html);

  return match?.[1] ? Number(match[1].replaceAll(",", "")) : undefined;
};

/** Reads the counts off GitHub's "Used by" page, which has no API. */
export const parseDependents = (html: string): Snapshot["dependents"] => {
  const packages = parseCount(html, "Packages?");
  const repositories = parseCount(html, "Repositor(?:y|ies)");

  return packages === undefined || repositories === undefined
    ? null
    : { packages, repositories };
};

export const takeSnapshot = async (
  options: Pick<RecordOptions, "fetch" | "sleep">
): Promise<Snapshot> => {
  const json = async (url: string) => {
    const response = await get(url, options);

    return response.json();
  };

  const npm = "https://api.npmjs.org";

  const range = rangeSchema.parse(
    await json(`${npm}/downloads/range/last-week/${PACKAGE}`)
  );

  const missing = range.downloads.find(({ downloads }) => downloads === 0);

  // npm reports 0 for a day it hasn't counted yet. Saving that would look like
  // a drop, so fail and let the run be repeated later.
  if (missing) {
    throw new Error(`npm has no downloads for ${missing.day} yet`);
  }

  const { downloads: versions } = versionsSchema.parse(
    await json(`${npm}/versions/${PACKAGE}/last-week`)
  );

  const peers: Snapshot["peers"] = {};

  for (const peer of PEERS) {
    // oxlint-disable-next-line no-await-in-loop -- npm turns away bursts of requests
    const point = await json(`${npm}/downloads/point/last-week/${peer}`);

    peers[peer] = pointSchema.parse(point).downloads;
  }

  // GitHub can rate limit the API or change the page. That shouldn't cost the
  // npm numbers, which can't be fetched again next week.
  const stars = await json(`https://api.github.com/repos/${REPOSITORY}`)
    .then((body) => repositorySchema.parse(body).stargazers_count)
    .catch(() => null);

  const dependents = await get(
    `https://github.com/${REPOSITORY}/network/dependents`,
    options
  )
    .then((response) => response.text())
    .then(parseDependents)
    .catch(() => null);

  let total = 0;

  for (const { downloads } of range.downloads) {
    total += downloads;
  }

  return {
    dependents,
    end: range.end,
    peers,
    stars,
    start: range.start,
    total,
    versions,
  };
};

const median = (values: number[]): number | undefined => {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  const upper = sorted[middle];
  const lower = sorted.length % 2 === 0 ? sorted[middle - 1] : upper;

  return upper === undefined || lower === undefined
    ? undefined
    : (lower + upper) / 2;
};

const signed = (value: number): string =>
  `${value < 0 ? "-" : "+"}${Math.abs(value).toLocaleString("en-US")}`;

const percent = (ratio: number): string =>
  `${signed(Math.round(ratio * 100))}%`;

/** A Markdown summary of the newest snapshot, against the one before it. */
export const report = (current: Snapshot, previous?: Snapshot): string => {
  const lines = [
    `## ${PACKAGE}, ${current.start} to ${current.end}`,
    "",
    `- Downloads: ${current.total.toLocaleString("en-US")}`,
    `- Stars: ${current.stars === null ? UNREAD : current.stars.toLocaleString("en-US")}`,
    current.dependents
      ? `- Dependents: ${current.dependents.repositories} repositories, ${current.dependents.packages} packages`
      : `- Dependents: ${UNREAD}`,
  ];

  if (!previous) {
    return [...lines, "", "First snapshot, so nothing to compare."].join("\n");
  }

  const peerChange = median(
    Object.entries(current.peers).flatMap(([name, downloads]) => {
      const before = previous.peers[name];

      return before ? [downloads / before - 1] : [];
    })
  );

  const versions = new Set([
    ...Object.keys(current.versions),
    ...Object.keys(previous.versions),
  ]);

  const movers = [...versions]
    .map((version) => {
      const after = current.versions[version] ?? 0;

      return {
        after,
        change: after - (previous.versions[version] ?? 0),
        version,
      };
    })
    .toSorted((a, b) => Math.abs(b.change) - Math.abs(a.change))
    .slice(0, MOVERS);

  return [
    ...lines,
    "",
    `### Since ${previous.start} to ${previous.end}`,
    "",
    `- Downloads: ${signed(current.total - previous.total)} (${percent(current.total / previous.total - 1)})`,
    `- Median of ${PEERS.length} other packages: ${peerChange === undefined ? "unknown" : percent(peerChange)}`,
    ...(current.stars === null || previous.stars === null
      ? []
      : [`- Stars: ${signed(current.stars - previous.stars)}`]),
    "",
    "| Version | Downloads | Change |",
    "| --- | ---: | ---: |",
    ...movers.map(
      ({ after, change, version }) =>
        `| ${version} | ${after.toLocaleString("en-US")} | ${signed(change)} |`
    ),
  ].join("\n");
};

const readHistory = async (file: string): Promise<Snapshot[]> => {
  const source = Bun.file(file);
  const text = (await source.exists()) ? await source.text() : "";

  return text
    .split("\n")
    .flatMap((line) => (line ? [snapshotSchema.parse(JSON.parse(line))] : []));
};

/** Appends this week's snapshot to `file` and returns the comparison. */
export const recordSnapshot = async (
  options: RecordOptions
): Promise<string> => {
  const history = await readHistory(options.file);
  const current = await takeSnapshot(options);

  // Running twice in a day would otherwise compare a week with itself.
  if (history.at(-1)?.end === current.end) {
    return report(current, history.at(-2));
  }

  await appendFile(options.file, `${JSON.stringify(current)}\n`);

  return report(current, history.at(-1));
};
