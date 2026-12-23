import { describe, expect, test } from "bun:test";

import { FilesError } from "../src/index.js";
import type { Adapter, ResumableDriver } from "../src/index.js";
import {
  guardKeys,
  refusedKey,
  refuseInBulk,
} from "../src/internal/key-guard.js";
import { fakeAdapter } from "./fake-adapter.js";

const refuse = (key: string): FilesError | undefined =>
  key.startsWith("/")
    ? refusedKey("store", key, 'starts with "/".')
    : undefined;

const REFUSED = {
  code: "Invalid",
  message: 'store: key "/a" starts with "/". Rename the key.',
};

const recording = (errors?: { error: FilesError; key: string }[]) => {
  const sent: string[][] = [];

  const deleteMany = refuseInBulk((keys) => {
    sent.push(keys);

    return Promise.resolve({ results: keys, ...(errors && { errors }) });
  }, refuse);

  return { deleteMany, sent };
};

describe("guardKeys", () => {
  test("refuses the key in every call that names one, before the adapter runs", async () => {
    const adapter = guardKeys(fakeAdapter(), refuse);
    await adapter.upload("a", "keep");

    for (const call of [
      () => adapter.copy("a", "/a"),
      () => adapter.copy("/a", "a"),
      () => adapter.delete("/a"),
      () => adapter.download("/a"),
      () => adapter.exists("/a"),
      () => adapter.head("/a"),
      () => adapter.signedUploadUrl("/a", { expiresIn: 60 }),
      () => adapter.upload("/a", "x"),
      () => adapter.url("/a"),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one call at a time, so a failure names it
      await expect(call()).rejects.toMatchObject(REFUSED);
    }

    const kept = await adapter.download("a");
    expect(await kept.text()).toBe("keep");
    await adapter.copy("a", "b");
    expect(await adapter.exists("b")).toBe(true);
  });

  test("guards the optional methods an adapter has", async () => {
    const driver = {} as ResumableDriver;

    const adapter = guardKeys(
      {
        ...fakeAdapter(),
        deleteMany: (keys) => Promise.resolve({ results: keys }),
        resumableUpload: () => driver,
      } as Adapter,
      refuse
    );

    expect(adapter.resumableUpload?.("a", {} as never)).toBe(driver);
    expect(() => adapter.resumableUpload?.("/a", {} as never)).toThrow(
      REFUSED.message
    );
    expect(await adapter.deleteMany?.(["/a", "b"])).toMatchObject({
      errors: [{ error: REFUSED, key: "/a" }],
      results: ["b"],
    });
  });
});

describe("refuseInBulk", () => {
  test("passes a batch with nothing to refuse straight through", async () => {
    const { deleteMany, sent } = recording();
    expect(await deleteMany(["a", "b"])).toEqual({ results: ["a", "b"] });
    expect(sent).toEqual([["a", "b"]]);
  });

  test("keeps the store's own errors beside the refusals", async () => {
    const failed = { error: new FilesError("Provider", "no"), key: "b" };
    const { deleteMany, sent } = recording([failed]);
    const { errors } = await deleteMany(["/a", "b"]);
    expect(errors?.map(({ key }) => key)).toEqual(["b", "/a"]);
    expect(sent).toEqual([["b"]]);
  });

  test("stopOnError sends nothing after the first refused key", async () => {
    const { deleteMany, sent } = recording();
    expect(
      await deleteMany(["a", "/a", "b"], { stopOnError: true })
    ).toMatchObject({ errors: [{ key: "/a" }], results: ["a"] });
    expect(sent).toEqual([["a"]]);

    const failed = { error: new FilesError("Provider", "no"), key: "a" };
    const stopped = recording([failed]);

    const { errors } = await stopped.deleteMany(["a", "/a"], {
      stopOnError: true,
    });

    expect(errors).toEqual([failed]);
  });
});
