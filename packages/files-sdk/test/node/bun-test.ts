import { syncBuiltinESMExports } from "node:module";
import path from "node:path";

import * as vitest from "vitest";

// `bun:test`, on Vitest: what the tests use of it that Vitest spells its own way.

const { vi } = vitest;

vitest.expect.extend({
  toBeFunction: (value) => ({
    message: () => `expected ${String(value)} to be a function`,
    pass: typeof value === "function",
  }),
  toBeNumber: (value) => ({
    message: () => `expected ${String(value)} to be a number`,
    pass: typeof value === "number",
  }),
  toBeString: (value) => ({
    message: () => `expected ${String(value)} to be a string`,
    pass: typeof value === "string",
  }),
  toEndWith: (value, end: string) => ({
    message: () => `expected ${String(value)} to end with ${end}`,
    pass: String(value).endsWith(end),
  }),
  toStartWith: (value, start: string) => ({
    message: () => `expected ${String(value)} to start with ${start}`,
    pass: String(value).startsWith(start),
  }),
});

export const { afterAll, afterEach, beforeAll, beforeEach, describe, expect } =
  vitest;

export const test = Object.assign(vitest.test, {
  failing: vitest.test.fails,
});

/**
 * Bun swaps a module out even where it is loaded already. Here a test has to
 * mock first, then `import()` what uses it.
 */
const mockModule = (
  specifier: string,
  factory: () => Record<string, unknown>
): void => {
  const { testPath = "" } = vitest.expect.getState();

  vi.doMock(
    specifier.startsWith(".")
      ? path.resolve(path.dirname(testPath), specifier)
      : specifier,
    () => {
      const module = factory();

      return { default: module, ...module };
    }
  );
};

export const mock = Object.assign(
  (implementation?: Parameters<typeof vi.fn>[0]) => vi.fn(implementation),
  {
    module: mockModule,
    restore: () => {
      vi.restoreAllMocks();
      syncBuiltinESMExports();
    },
  }
);

/**
 * Bun can replace what `import * as fsp from "node:fs/promises"` exports. On
 * Node those are fixed, but follow the module's default export when told to.
 */
export const spyOn = (
  target: Record<string | symbol, unknown>,
  method: string
) => {
  const builtin = target[Symbol.toStringTag] === "Module";

  const spy = vi.spyOn(
    builtin ? (target.default as Record<string, unknown>) : target,
    method as never
  ) as vitest.Mock;

  if (builtin) {
    const restore = spy.mockRestore.bind(spy);
    syncBuiltinESMExports();

    spy.mockRestore = () => {
      restore();
      syncBuiltinESMExports();

      return spy;
    };
  }

  return spy;
};
