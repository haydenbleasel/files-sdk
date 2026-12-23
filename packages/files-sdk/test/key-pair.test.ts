import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { resolveKeyPair } from "../src/internal/key-pair.js";
import { vultr } from "../src/vultr/index.js";

const NAMES = [
  "PAIR_TEST_KEY",
  "PAIR_TEST_SECRET",
  "PAIR_TEST_KEY_ALIAS",
  "PAIR_TEST_SECRET_ALIAS",
  "VULTR_ACCESS_KEY_ID",
  "VULTR_SECRET_ACCESS_KEY",
];

const resolve = (opts: { accessKeyId?: string; secretAccessKey?: string }) =>
  resolveKeyPair(opts, {
    adapter: "example",
    env: [
      ["PAIR_TEST_KEY", "PAIR_TEST_SECRET"],
      ["PAIR_TEST_KEY_ALIAS", "PAIR_TEST_SECRET_ALIAS"],
    ],
    note: " (or the aliases)",
  });

describe("resolveKeyPair", () => {
  const saved = new Map<string, string | undefined>();

  beforeEach(() => {
    for (const name of NAMES) {
      saved.set(name, process.env[name]);
      Reflect.deleteProperty(process.env, name);
    }
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
  });

  test("a whole pair in options wins over the environment's", () => {
    process.env.PAIR_TEST_KEY = "env-key";
    process.env.PAIR_TEST_SECRET = "env-secret";
    const pair = { accessKeyId: "key", secretAccessKey: "secret" };
    expect(resolve(pair)).toEqual(pair);
  });

  test("falls back to the environment, then to its aliases", () => {
    process.env.PAIR_TEST_KEY_ALIAS = "alias-key";
    process.env.PAIR_TEST_SECRET_ALIAS = "alias-secret";
    expect(resolve({})).toEqual({
      accessKeyId: "alias-key",
      secretAccessKey: "alias-secret",
    });
    process.env.PAIR_TEST_KEY = "env-key";
    process.env.PAIR_TEST_SECRET = "env-secret";
    expect(resolve({})).toEqual({
      accessKeyId: "env-key",
      secretAccessKey: "env-secret",
    });
  });

  test("a key ID in code takes its secret from the environment", () => {
    process.env.PAIR_TEST_SECRET = "env-secret";
    const pair = { accessKeyId: "key", secretAccessKey: "env-secret" };
    expect(resolve({ accessKeyId: "key" })).toEqual(pair);
    // Naming the environment's own key is the same pair.
    process.env.PAIR_TEST_KEY = "key";
    expect(resolve({ accessKeyId: "key" })).toEqual(pair);
  });

  test("refuses to complete one pair from another", () => {
    process.env.PAIR_TEST_KEY = "env-key";
    process.env.PAIR_TEST_SECRET = "env-secret";
    expect(() => resolve({ accessKeyId: "key" })).toThrow(
      "example adapter: `accessKeyId` was passed without `secretAccessKey`"
    );
    expect(() => resolve({ secretAccessKey: "secret" })).toThrow(
      "example adapter: `secretAccessKey` was passed without `accessKeyId`"
    );
  });

  test("names the env vars when a half is missing or empty", () => {
    const message =
      "example adapter: missing credentials. Pass `accessKeyId` + `secretAccessKey` or set PAIR_TEST_KEY + PAIR_TEST_SECRET (or the aliases).";

    expect(() => resolve({})).toThrow(message);
    expect(() => resolve({ accessKeyId: "key" })).toThrow(message);
    process.env.PAIR_TEST_KEY = "env-key";
    process.env.PAIR_TEST_SECRET = "env-secret";
    expect(() => resolve({ accessKeyId: "" })).toThrow(message);
  });

  test("an adapter refuses a key that isn't the environment's", () => {
    process.env.VULTR_ACCESS_KEY_ID = "env-key";
    process.env.VULTR_SECRET_ACCESS_KEY = "env-secret";
    expect(() =>
      vultr({ accessKeyId: "key", bucket: "b", region: "ewr1" })
    ).toThrow("vultr adapter: `accessKeyId` was passed without");
  });
});
