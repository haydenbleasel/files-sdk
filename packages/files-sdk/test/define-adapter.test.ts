import { describe, expect, test } from "bun:test";

import { FilesError } from "../src/index.js";
import type { Adapter } from "../src/index.js";
import { defineAdapter } from "../src/internal/define-adapter.js";
import { memory } from "../src/memory/index.js";

const mapError = (cause: unknown): FilesError =>
  new FilesError(
    cause instanceof Error && cause.message === "404" ? "NotFound" : "Provider",
    "mapped",
    cause
  );

const failing = (message: string) => () => Promise.reject(new Error(message));

const define = (overrides: Partial<Adapter> = {}): Adapter => {
  const { exists: _exists, ...rest } = memory();

  return defineAdapter<Adapter>(mapError, { ...rest, ...overrides });
};

describe("defineAdapter", () => {
  test("maps what each verb throws, sync or async", async () => {
    const fail = failing("boom");

    const adapter = define({
      copy: fail,
      delete: fail,
      deleteMany: fail,
      download: fail,
      exists: fail,
      head: fail,
      list: fail,
      move: fail,
      signedUploadUrl: fail,
      upload: fail,
      url: () => {
        throw new Error("sync");
      },
    });

    const calls = [
      adapter.copy("a", "b"),
      adapter.delete("a"),
      adapter.deleteMany?.(["a"]),
      adapter.download("a"),
      adapter.exists("a"),
      adapter.head("a"),
      adapter.list(),
      adapter.move?.("a", "b"),
      adapter.signedUploadUrl("a", { expiresIn: 1 }),
      adapter.upload("a", "x"),
      adapter.url("a"),
    ];

    for (const call of calls) {
      // oxlint-disable-next-line no-await-in-loop -- one assertion per verb
      await expect(call).rejects.toMatchObject({
        code: "Provider",
        message: "mapped",
      });
    }
  });

  test("leaves a FilesError as it is", async () => {
    const refusal = new FilesError("Invalid", "no");
    const adapter = define({ head: () => Promise.reject(refusal) });
    await expect(adapter.head("a")).rejects.toBe(refusal);
  });

  test("reports a failure after an abort as the abort", async () => {
    const adapter = define({ download: failing("socket closed") });
    const signal = AbortSignal.abort(new Error("stop"));
    await expect(adapter.download("a", { signal })).rejects.toMatchObject({
      aborted: true,
    });
    await expect(adapter.download("a", {})).rejects.toMatchObject({
      message: "mapped",
    });
  });

  test("derives exists() from head(), and reads NotFound as false", async () => {
    const adapter = define();
    await adapter.upload("a.txt", "x");
    expect(await adapter.exists("a.txt")).toBe(true);
    expect(await adapter.exists("b.txt")).toBe(false);
    expect(await define({ exists: failing("404") }).exists("a")).toBe(false);
    await expect(define({ head: failing("500") }).exists("a")).rejects.toThrow(
      "mapped"
    );
  });

  test("keeps a lazy raw getter lazy, and optional verbs absent", () => {
    const client: { current?: string } = {};

    const {
      exists: _exists,
      move: _move,
      deleteMany: _many,
      ...rest
    } = memory();

    const adapter = defineAdapter<Adapter>(
      mapError,
      Object.defineProperty({ ...rest }, "raw", { get: () => client.current })
    );

    client.current = "loaded";
    expect(adapter.raw).toBe("loaded");
    expect(adapter.move).toBeUndefined();
    expect(adapter.deleteMany).toBeUndefined();
  });
});
