import { fileURLToPath } from "node:url";

import type { Plugin } from "vitest/config";
import { defineConfig } from "vitest/config";

const here = (relative: string): string =>
  fileURLToPath(new URL(relative, import.meta.url));

/** Gives a test that uses the `Bun` global the stand-in, as an import. */
const bunInTests: Plugin = {
  enforce: "pre",
  name: "bun-in-tests",
  transform: {
    filter: { code: /\bBun\./u, id: /\/test\/(?!node\/)/u },
    // On the first line, which keeps the line numbers.
    handler: (code) =>
      `import { bun as Bun } from ${JSON.stringify(here("bun.ts"))}; ${code}`,
  },
};

/**
 * `bun run test:node`: the same suite as `bun test`, on the Node that is on the
 * PATH. Most users run the SDK there, and streams, `fetch` and sockets behave
 * differently enough that a bug can pass every test on Bun.
 *
 * The tests stay written for Bun. `bun:test` resolves to `bun-test.ts`, and the
 * few `Bun` APIs they call to `bun.ts`. There is no `Bun` global, so the SDK and
 * its dependencies still see plain Node.
 */
export default defineConfig({
  plugins: [bunInTests],
  resolve: { alias: { "bun:test": here("bun-test.ts") } },
  root: here("../.."),
  test: {
    exclude: [
      "**/*.live.test.ts",
      // Constructs every adapter, `bun-s3` included, for a table in the docs.
      "test/adapter-capabilities.test.ts",
      // Reads the build with Bun's transpiler.
      "test/build-output.test.ts",
      // The adapter wraps a client that only Bun has.
      "test/bun-s3.test.ts",
      // Tests a maintenance script that runs on Bun.
      "test/download-history.test.ts",
      // Compiles its fixtures with a Bun loader plugin.
      "test/use-files-svelte-component.test.ts",
    ],
    include: ["test/**/*.test.{ts,tsx}"],
    pool: "forks",
    setupFiles: [here("setup.ts")],
    silent: "passed-only",
    testTimeout: 15_000,
  },
});
