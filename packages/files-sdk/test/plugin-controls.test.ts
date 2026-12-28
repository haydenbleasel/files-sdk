import { describe, expect, test } from "bun:test";

import { compression } from "../src/compression/index.js";
import { contentType } from "../src/content-type/index.js";
import { dedup } from "../src/dedup/index.js";
import { encryption, generateEncryptionKey } from "../src/encryption/index.js";
import { failover } from "../src/failover/index.js";
import { createFiles, Files, FilesError } from "../src/index.js";
import type { Adapter, FilesPlugin } from "../src/index.js";
import { tiering } from "../src/tiering/index.js";
import { validation } from "../src/validation/index.js";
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

/** A backend whose `head()` never answers. */
const hungBackend = (): Adapter => ({ ...fakeAdapter(), head: hang });

const coldRoute = () => "cold" as const;

const failsOver = () => true;

const SHARED: [string, (backend: Adapter) => FilesPlugin][] = [
  ["tiering()", (backend) => tiering({ cold: backend, route: coldRoute })],
  [
    "failover()",
    (backend) => failover({ secondaries: backend, shouldFailover: failsOver }),
  ],
];

describe("a plugin installed on two instances serves each with its own defaults", () => {
  for (const [name, plugin] of SHARED) {
    test(`${name} uses the timeout of the instance it was called on`, async () => {
      const plugins = [plugin(hungBackend())];
      const quick = new Files({ adapter: fakeAdapter(), plugins, timeout: 10 });
      // Installed second, so its defaults used to replace the first one's.
      const patient = new Files({ adapter: fakeAdapter(), plugins });
      expect(patient.defaults.timeout).toBeUndefined();
      const error = await failure(quick.head("missing"));
      expect(error.timedOut).toBe(true);
      // The read-only view keeps them too.
      const viewError = await failure(quick.readonly().head("missing"));
      expect(viewError.timedOut).toBe(true);
    }, 1000);
  }

  test("a customized copy of a plugin is installed as it is", async () => {
    const seen: string[] = [];
    const base = tiering({ cold: fakeAdapter(), route: hotRoute });

    const files = new Files({
      adapter: fakeAdapter(),
      plugins: [
        {
          ...base,
          wrap: (op, next) => {
            seen.push(op.kind);

            return next(op);
          },
        },
      ],
    });

    await files.upload("a", "v1");
    expect(seen).toEqual(["upload"]);
  });
});

/** A body that sends three bytes and then stalls, recording its cancellation. */
const stalledBody = () => {
  const state = { cancelled: false };

  const body = new ReadableStream<Uint8Array>({
    cancel: () => {
      state.cancelled = true;
    },
    start: (controller) => {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });

  return { body, state };
};

const BODY_READERS: [string, () => FilesPlugin | Promise<FilesPlugin>][] = [
  ["compression()", () => compression()],
  ["contentType()", () => contentType()],
  ["dedup()", () => dedup()],
  ["encryption()", async () => encryption(await generateEncryptionKey())],
  ["validation()", () => validation({ maxSize: 100 })],
];

describe("a plugin reading a stream body stops when the caller aborts", () => {
  for (const [name, plugin] of BODY_READERS) {
    test(`${name} rejects and cancels a stalled source`, async () => {
      const files = createFiles({
        adapter: fakeAdapter(),
        plugins: [await plugin()],
      });

      const { body, state } = stalledBody();

      const error = await failure(
        files.upload("a.bin", body, { signal: AbortSignal.timeout(10) })
      );

      expect(error.aborted).toBe(true);
      expect(state.cancelled).toBe(true);
    }, 1000);
  }

  test("contentType() rejects an already-aborted upload whose source fails to cancel", async () => {
    const files = createFiles({
      adapter: fakeAdapter(),
      plugins: [contentType()],
    });

    const body = new ReadableStream<Uint8Array>({
      cancel: () => Promise.reject(new Error("cancel failed")),
    });

    const error = await failure(
      files.upload("a.bin", body, { signal: AbortSignal.abort() })
    );

    expect(error.aborted).toBe(true);
  }, 1000);
});
