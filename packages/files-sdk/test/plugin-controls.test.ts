import { describe, expect, test } from "bun:test";

import { dedup } from "../src/dedup/index.js";
import { createFiles, FilesError } from "../src/index.js";
import type { Adapter, Files, FilesPlugin } from "../src/index.js";
import { tiering } from "../src/tiering/index.js";
import { versioning } from "../src/versioning/index.js";
import { fakeAdapter } from "./fake-adapter.js";

/** A provider call that never answers, however it's cancelled. */
const hang = (): Promise<never> => Promise.withResolvers<never>().promise;

const seeded = async (overrides: Partial<Adapter> = {}): Promise<Adapter> => {
  const inner = fakeAdapter();
  await inner.upload("a", "v1", {});

  return { ...inner, ...overrides };
};

const failure = async (run: Promise<unknown>): Promise<FilesError> => {
  const error = await run.catch((error_: unknown) => error_);

  expect(error).toBeInstanceOf(FilesError);

  return error as FilesError;
};

const hotRoute = () => "hot" as const;

interface Case {
  name: string;
  plugin: () => FilesPlugin;
  stuck: "copy" | "delete" | "exists" | "head" | "list";
  run: (
    files: Files,
    options: { signal?: AbortSignal; timeout?: number }
  ) => Promise<unknown>;
}

const cold = () =>
  tiering({ cold: fakeAdapter(), fallback: true, route: hotRoute });

const CASES: Case[] = [
  {
    name: "versioning() snapshot head",
    plugin: () => versioning(),
    run: (files, options) => files.upload("a", "v2", options),
    stuck: "head",
  },
  {
    name: "versioning() snapshot copy",
    plugin: () => versioning(),
    run: (files, options) => files.delete("a", options),
    stuck: "copy",
  },
  {
    name: "versioning() prune",
    plugin: () => versioning({ limit: 1 }),
    run: (files, options) => files.copy("b", "a", options),
    stuck: "list",
  },
  {
    name: "dedup() blob probe",
    plugin: () => dedup(),
    run: (files, options) => files.upload("b", "v1", options),
    stuck: "exists",
  },
  {
    name: "tiering() lookup before url()",
    plugin: cold,
    run: (files, options) => files.url("a", options),
    stuck: "exists",
  },
  {
    name: "tiering() lookup before copy()",
    plugin: cold,
    run: (files, options) => files.copy("a", "b", options),
    stuck: "exists",
  },
  {
    name: "tiering() eviction after upload()",
    plugin: () =>
      tiering({ cold: fakeAdapter(), fallback: true, route: () => "cold" }),
    run: (files, options) => files.upload("a", "v2", options),
    stuck: "delete",
  },
];

describe("a plugin's own provider calls honor the caller's controls", () => {
  for (const { name, plugin, run, stuck } of CASES) {
    test(`${name} is cut off by timeout`, async () => {
      const adapter = await seeded({ [stuck]: hang });
      await adapter.upload("b", "other", {});
      const files = createFiles({ adapter, plugins: [plugin()] });
      const error = await failure(run(files, { timeout: 10 }));
      expect(error.timedOut).toBe(true);
    }, 1000);

    test(`${name} is cut off by signal`, async () => {
      const adapter = await seeded({ [stuck]: hang });
      await adapter.upload("b", "other", {});
      const files = createFiles({ adapter, plugins: [plugin()] });

      const error = await failure(
        run(files, { signal: AbortSignal.timeout(10) })
      );

      expect(error.aborted).toBe(true);
    }, 1000);
  }

  test("an already-aborted delete leaves no snapshot behind", async () => {
    const files = createFiles({
      adapter: await seeded(),
      plugins: [versioning()],
    });

    await failure(files.delete("a", { signal: AbortSignal.abort() }));
    expect(await files.versions("a")).toHaveLength(0);
  });
});
