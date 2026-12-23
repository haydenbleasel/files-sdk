import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { S3Client } from "@aws-sdk/client-s3";
import { AwsClient } from "aws4fetch";

import { Files } from "../src/index.js";
import { seaweedfs } from "../src/seaweedfs/index.js";
import { makeFakeS3 } from "./fake-s3-server.js";

const ENV_KEYS = ["SEAWEEDFS_ACCESS_KEY_ID", "SEAWEEDFS_SECRET_ACCESS_KEY"];
const saved = new Map(ENV_KEYS.map((name) => [name, process.env[name]]));

const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    process.env[name] = value;
  }
};

const SERVER = { bucket: "uploads", endpoint: "http://localhost:8333" };

const OPTIONS = {
  ...SERVER,
  accessKeyId: "AKID",
  secretAccessKey: "SECRET",
};

const credentialIn = (url: string): string =>
  new URL(url).searchParams.get("X-Amz-Credential") ?? "";

describe("seaweedfs adapter", () => {
  beforeEach(() => {
    for (const name of ENV_KEYS) {
      restore(name, undefined);
    }
  });

  afterEach(() => {
    for (const [name, value] of saved) {
      restore(name, value);
    }
  });

  test("defaults to path style and the us-east-1 region on the aws-sdk client", async () => {
    const adapter = seaweedfs(OPTIONS);
    expect(adapter.name).toBe("seaweedfs");
    expect(adapter.raw).toBeUndefined();

    const url = await adapter.url("a.txt");
    expect(url).toStartWith("http://localhost:8333/uploads/a.txt?");
    expect(credentialIn(url)).toContain("/us-east-1/s3/");
    const client = adapter.raw as S3Client;
    expect(await client.config.region()).toBe("us-east-1");
    expect(await client.config.forcePathStyle).toBe(true);
  });

  test("keeps the same defaults on the fetch client", async () => {
    const adapter = seaweedfs({ ...OPTIONS, client: "fetch" });
    expect(adapter.name).toBe("seaweedfs-fetch");
    expect(adapter.raw).toBeInstanceOf(AwsClient);
    const url = await adapter.url("a.txt");
    expect(url).toStartWith("http://localhost:8333/uploads/a.txt?");
    expect(credentialIn(url)).toContain("/us-east-1/s3/");
  });

  test("declares no bucket notifications", () => {
    expect(seaweedfs(OPTIONS).capabilities?.events).toBe(false);
    expect(
      seaweedfs({ ...OPTIONS, client: "fetch" }).capabilities?.events
    ).toBe(false);
  });

  test("names what it can't start without", () => {
    expect(() => seaweedfs({ ...OPTIONS, endpoint: "" })).toThrow(
      "seaweedfs adapter: missing endpoint. Pass `endpoint` (e.g. http://localhost:8333)."
    );
    expect(() => seaweedfs(SERVER)).toThrow(
      "seaweedfs adapter: missing credentials. Pass `accessKeyId` + `secretAccessKey` or set SEAWEEDFS_ACCESS_KEY_ID + SEAWEEDFS_SECRET_ACCESS_KEY"
    );
  });

  test.each([["SEAWEEDFS_ACCESS_KEY_ID", "SEAWEEDFS_SECRET_ACCESS_KEY"]])(
    "reads %s and %s",
    async (keyName, secretName) => {
      process.env[keyName] = "ENVKEY";
      process.env[secretName] = "ENVSECRET";
      expect(credentialIn(await seaweedfs(SERVER).url("a.txt"))).toStartWith(
        "ENVKEY/"
      );
    }
  );

  test.each(["/a.txt", "b//a.txt", String.raw`b\a.txt`])(
    "refuses the key %p, which SeaweedFS would store as another",
    async (key) => {
      const fake = makeFakeS3("uploads");

      const files = new Files({
        adapter: seaweedfs({
          ...OPTIONS,
          client: "fetch",
          fetch: fake.fetchImpl,
        }),
      });

      await files.upload("a.txt", "keep");
      const sent = fake.requests.length;
      await expect(files.move("a.txt", key)).rejects.toMatchObject({
        code: "Invalid",
      });
      await expect(files.delete(key)).rejects.toMatchObject({
        code: "Invalid",
      });
      expect(fake.requests).toHaveLength(sent);
    }
  );
});
