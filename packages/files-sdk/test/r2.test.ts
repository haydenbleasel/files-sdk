import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Readable } from "node:stream";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  S3Client,
  UploadPartCommand,
} from "@aws-sdk/client-s3";
import { sdkStreamMixin } from "@smithy/util-stream";
import { mockClient } from "aws-sdk-client-mock";
import { AwsClient } from "aws4fetch";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { r2 } from "../src/r2/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { makeFakeS3 } from "./fake-s3-server.js";

const makeAdapter = () =>
  r2({
    accessKeyId: "K",
    accountId: "ACCT",
    bucket: "uploads",
    secretAccessKey: "S",
  });

const streamBody = (text: string) =>
  sdkStreamMixin(Readable.from(Buffer.from(text)));

describe("r2 adapter — HTTP path", () => {
  test("does not advertise native conditional operations", () => {
    const files = new Files({ adapter: makeAdapter() });

    expect(files.capabilities.conditional).toEqual({
      copy: {
        atomicSourceDestination: false,
        destinationCreate: false,
        destinationReplace: false,
        sourceEtag: false,
      },
      create: false,
      delete: false,
      exactRead: false,
      multipart: { create: false, replace: false },
      replace: false,
    });
  });

  test("uses S3-compatible endpoint with auto region and path-style", async () => {
    const adapter = r2({
      accessKeyId: "AKID",
      accountId: "ACCT",
      bucket: "uploads",
      secretAccessKey: "SECRET",
    });

    expect(adapter.name).toBe("r2-http");
    // The s3 adapter is loaded lazily, so `raw` is undefined until any
    // method has run. `head()` here forces the import (and is mocked away
    // by the global s3Mock — the rejection doesn't matter; we just want
    // the inner adapter to materialize so `raw` becomes accessible).
    await adapter.head("touch").catch(() => {});
    const client = adapter.raw as S3Client;
    expect(await client.config.region()).toBe("auto");
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe("acct.r2.cloudflarestorage.com");
  });

  test("endpoint override replaces the default R2 hostname (jurisdiction buckets)", async () => {
    const adapter = r2({
      accessKeyId: "AKID",
      accountId: "ACCT",
      bucket: "uploads",
      endpoint: "https://acct.eu.r2.cloudflarestorage.com",
      secretAccessKey: "SECRET",
    });

    await adapter.head("touch").catch(() => {});
    const client = adapter.raw as S3Client;
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe("acct.eu.r2.cloudflarestorage.com");
  });

  test("endpoint override makes accountId optional (S3-compatible stand-ins)", async () => {
    const oldId = process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCOUNT_ID;

    try {
      const adapter = r2({
        accessKeyId: "AKID",
        bucket: "uploads",
        endpoint: "http://localhost:9000",
        secretAccessKey: "SECRET",
      });

      await adapter.head("touch").catch(() => {});
      const client = adapter.raw as S3Client;
      const endpoint = await client.config.endpoint?.();
      expect(endpoint?.hostname).toBe("localhost");
    } finally {
      if (oldId) {
        process.env.R2_ACCOUNT_ID = oldId;
      }
    }
  });

  test("missing credentials throws at construction even with accountId set", () => {
    const oldKey = process.env.R2_ACCESS_KEY_ID;
    const oldSecret = process.env.R2_SECRET_ACCESS_KEY;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;

    try {
      expect(() => r2({ accountId: "ACCT", bucket: "uploads" })).toThrow(
        /credentials/u
      );
    } finally {
      if (oldKey) {
        process.env.R2_ACCESS_KEY_ID = oldKey;
      }

      if (oldSecret) {
        process.env.R2_SECRET_ACCESS_KEY = oldSecret;
      }
    }
  });

  test("missing accountId throws at construction", () => {
    const oldId = process.env.R2_ACCOUNT_ID;
    const oldKey = process.env.R2_ACCESS_KEY_ID;
    const oldSecret = process.env.R2_SECRET_ACCESS_KEY;
    delete process.env.R2_ACCOUNT_ID;
    delete process.env.R2_ACCESS_KEY_ID;
    delete process.env.R2_SECRET_ACCESS_KEY;

    try {
      expect(() => r2({ bucket: "uploads" })).toThrow(/accountId/u);
    } finally {
      if (oldId) {
        process.env.R2_ACCOUNT_ID = oldId;
      }

      if (oldKey) {
        process.env.R2_ACCESS_KEY_ID = oldKey;
      }

      if (oldSecret) {
        process.env.R2_SECRET_ACCESS_KEY = oldSecret;
      }
    }
  });

  test("url() returns a presigned GET URL by default", async () => {
    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    const url = await files.url("a.txt");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("a.txt");
    expect(url).toContain("X-Amz-Expires=3600");
  });

  test("url() returns the publicBaseUrl when configured (skips signing)", async () => {
    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    expect(files.capabilities.publicUrl).toBe(true);
    expect(await files.url("a.txt")).toBe("https://pub.r2.dev/a.txt");
  });

  test("url() with an explicit expiresIn signs even with publicBaseUrl", async () => {
    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    const signed = await files.url("a.txt", { expiresIn: 90 });
    expect(signed).toStartWith("https://acct.r2.cloudflarestorage.com/");
    expect(signed).toContain("X-Amz-Signature=");
    expect(signed).toContain("X-Amz-Expires=90");
  });

  test("defaultUrlExpiresIn reaches the presigned URL on both engines", async () => {
    for (const client of ["aws-sdk", "fetch"] as const) {
      const files = new Files({
        adapter: r2({
          accessKeyId: "K",
          accountId: "ACCT",
          bucket: "uploads",
          client,
          defaultUrlExpiresIn: 120,
          secretAccessKey: "S",
        }),
      });

      // eslint-disable-next-line no-await-in-loop -- one engine at a time
      expect(await files.url("a.txt")).toContain("X-Amz-Expires=120");
    }
  });

  test("delegates upload to underlying S3 client", async () => {
    const s3Mock = mockClient(S3Client);
    s3Mock.reset();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"ok"' });

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    const result = await files.upload("a.txt", "hi");
    expect(result.etag).toBe("ok");
    s3Mock.reset();
  });

  describe("HTTP path delegates to the lazy-loaded inner s3 adapter", () => {
    const s3Mock = mockClient(S3Client);
    beforeEach(() => s3Mock.reset());
    afterEach(() => s3Mock.reset());

    test("copy issues a CopyObjectCommand against the inner s3 client", async () => {
      s3Mock.on(CopyObjectCommand).resolves({});
      const files = new Files({ adapter: makeAdapter() });
      await files.copy("from.txt", "to.txt");
      const calls = s3Mock.commandCalls(CopyObjectCommand);
      expect(calls).toHaveLength(1);
      const [call] = calls;

      if (!call) {
        throw new Error("expected one CopyObjectCommand call");
      }

      const [{ input }] = call.args;
      expect(input.Bucket).toBe("uploads");
      expect(input.Key).toBe("to.txt");
      expect(input.CopySource).toBe("uploads/from.txt");
    });

    test("delete issues a DeleteObjectCommand", async () => {
      s3Mock.on(DeleteObjectCommand).resolves({});
      const files = new Files({ adapter: makeAdapter() });
      await files.delete("a.txt");
      const calls = s3Mock.commandCalls(DeleteObjectCommand);
      expect(calls).toHaveLength(1);
    });

    test("deleteMany delegates to the inner s3 adapter's bulk delete", async () => {
      const { DeleteObjectsCommand } = await import("@aws-sdk/client-s3");
      s3Mock.on(DeleteObjectsCommand).resolves({
        Deleted: [{ Key: "a.txt" }, { Key: "b.txt" }],
      });
      const files = new Files({ adapter: makeAdapter() });
      const result = await files.delete(["a.txt", "b.txt"]);
      expect(result.results.toSorted()).toEqual(["a.txt", "b.txt"]);
      expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(1);
    });

    test("operation signals reach the inner s3 client for copy/delete/exists/head", async () => {
      const { signal } = new AbortController();
      s3Mock.on(HeadObjectCommand).resolves({});
      s3Mock.on(DeleteObjectCommand).resolves({});
      s3Mock.on(CopyObjectCommand).resolves({});
      const files = new Files({ adapter: makeAdapter() });

      await files.head("a.txt", { signal });
      await files.exists("a.txt", { signal });
      await files.delete("a.txt", { signal });
      await files.copy("a.txt", "b.txt", { signal });

      const calls = [
        ...s3Mock.commandCalls(HeadObjectCommand),
        ...s3Mock.commandCalls(DeleteObjectCommand),
        ...s3Mock.commandCalls(CopyObjectCommand),
      ];

      expect(calls).toHaveLength(4);

      for (const call of calls) {
        const [, options] = call.args as [
          unknown,
          { abortSignal?: AbortSignal }?,
        ];

        expect(options).toEqual({ abortSignal: signal });
      }
    });

    test("download issues a GetObjectCommand and returns a StoredFile", async () => {
      s3Mock.on(GetObjectCommand).resolves({
        Body: streamBody("hello"),
        ContentLength: 5,
        ContentType: "text/plain",
        ETag: '"abc"',
        LastModified: new Date("2026-01-01T00:00:00Z"),
      });
      const files = new Files({ adapter: makeAdapter() });
      const got = await files.download("a.txt");
      expect(await got.text()).toBe("hello");
      expect(got.type).toBe("text/plain");
    });

    test("head issues a HeadObjectCommand and returns metadata", async () => {
      s3Mock.on(HeadObjectCommand).resolves({
        ContentLength: 5,
        ContentType: "text/plain",
        ETag: '"abc"',
        LastModified: new Date("2026-01-01T00:00:00Z"),
      });
      const files = new Files({ adapter: makeAdapter() });
      const info = await files.head("a.txt");
      expect(info.key).toBe("a.txt");
      expect(info.size).toBe(5);
      expect(info.contentType).toBe("text/plain");
    });

    test("exists maps HeadObjectCommand success and 404 correctly", async () => {
      const files = new Files({ adapter: makeAdapter() });

      s3Mock.on(HeadObjectCommand).resolves({});
      await expect(files.exists("a.txt")).resolves.toBe(true);

      s3Mock.reset();
      s3Mock.on(HeadObjectCommand).rejects(
        Object.assign(new Error("missing"), {
          $metadata: { httpStatusCode: 404 },
        })
      );
      await expect(files.exists("missing.txt")).resolves.toBe(false);
    });

    test("list issues a ListObjectsV2Command and maps Contents to StoredFiles", async () => {
      s3Mock.on(ListObjectsV2Command).resolves({
        Contents: [
          {
            ETag: '"a"',
            Key: "a.txt",
            LastModified: new Date("2026-01-01T00:00:00Z"),
            Size: 1,
          },
          {
            ETag: '"b"',
            Key: "b.txt",
            LastModified: new Date("2026-01-01T00:00:00Z"),
            Size: 2,
          },
        ],
        IsTruncated: false,
      });
      const files = new Files({ adapter: makeAdapter() });
      const out = await files.list({ prefix: "" });
      expect(out.items.map((i) => i.key)).toEqual(["a.txt", "b.txt"]);
    });

    test("signedUploadUrl returns a presigned PUT URL", async () => {
      const files = new Files({ adapter: makeAdapter() });

      const out = await files.signedUploadUrl("a.txt", {
        contentType: "text/plain",
        expiresIn: 60,
      });

      expect(out.method).toBe("PUT");

      if (out.method === "PUT") {
        expect(out.url).toContain("X-Amz-Signature=");
        expect(out.url).toContain("X-Amz-Expires=60");
      }

      // The aws-sdk engine binds the Content-Type, like the fetch engine.
      expect(
        new URL(out.url).searchParams.get("X-Amz-SignedHeaders")?.split(";")
      ).toContain("content-type");
    });

    test("signedUploadUrl with maxSize throws — R2 has no POST policy", async () => {
      // R2 doesn't implement the S3 POST Object API, so the inner s3
      // adapter's content-length-range POST form would 501 at upload time.
      // We reject up front instead. See issue #49.
      const files = new Files({ adapter: makeAdapter() });
      await expect(
        files.signedUploadUrl("a.txt", {
          contentType: "image/png",
          expiresIn: 60,
          maxSize: 5_000_000,
        })
      ).rejects.toThrow(/maxSize.*not supported/u);
    });

    test("signedUploadUrl with a positive minSize throws too; minSize 0 presigns", async () => {
      const files = new Files({ adapter: makeAdapter() });
      await expect(
        files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1 })
      ).rejects.toMatchObject({
        code: "Unsupported",
        message: expect.stringMatching(/^r2: `minSize` is not supported/u),
      });

      const out = await files.signedUploadUrl("a.txt", {
        expiresIn: 60,
        minSize: 0,
      });

      expect(out.method).toBe("PUT");
    });

    test("signedUploadUrl with maxSize rejects asynchronously on a direct adapter call", async () => {
      const adapter = makeAdapter();
      let pending: Promise<unknown> | undefined;
      expect(() => {
        pending = adapter.signedUploadUrl?.("a.txt", {
          expiresIn: 60,
          maxSize: 1024,
        });
      }).not.toThrow();
      await expect(pending).rejects.toThrow(/maxSize.*not supported/u);
    });

    test("raw is undefined before any method runs and resolves to the inner S3Client after", async () => {
      const adapter = makeAdapter();
      // The inner s3 adapter is only built on first method call.
      expect(adapter.raw).toBeUndefined();
      s3Mock.on(DeleteObjectCommand).resolves({});
      await adapter.delete("touch");
      expect(adapter.raw).toBeInstanceOf(S3Client);
    });
  });

  test("default error messages from the inner s3 adapter are relabeled as 'R2 error'", async () => {
    // Bypass the SDK mock and exercise the error mapper directly: it's
    // configured by the r2-http adapter to use 'R2 error' as the Provider
    // fallback. mapS3Error reads the message off whatever object is thrown,
    // so a no-message object hits the configured default.
    const { mapS3Error } = await import("../src/s3/index.js");

    const r2Messages = {
      Conflict: "Conflict",
      NotFound: "Not found",
      Provider: "R2 error",
      Unauthorized: "Unauthorized",
    } as const;

    const err = mapS3Error({ $metadata: { httpStatusCode: 500 } }, r2Messages);
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("R2 error");
  });
});

interface BindingEntry {
  bytes: Uint8Array;
  httpMetadata?: { contentType?: string };
  customMetadata?: Record<string, string>;
  etag: string;
  uploaded: Date;
  size: number;
}

const toBindingObject = ([k, v]: [string, BindingEntry]) => ({
  customMetadata: v.customMetadata,
  etag: v.etag,
  httpMetadata: v.httpMetadata,
  key: k,
  size: v.size,
  uploaded: v.uploaded,
});

const fakeBinding = () => {
  const map = new Map<string, BindingEntry>();
  let counter = 0;

  const bucket = {
    // Like the real binding, takes one key or an array of keys per call.
    delete(keys: string | string[]) {
      for (const key of Array.isArray(keys) ? keys : [keys]) {
        map.delete(key);
      }

      return Promise.resolve();
    },
    get(key: string, opts?: { range?: { offset?: number; length?: number } }) {
      const entry = map.get(key);

      if (!entry) {
        return Promise.resolve(null);
      }

      // Honor the native range option: the body holds only the slice, while
      // `size` stays the full object size (as the real R2 binding reports).
      const range = opts?.range;
      const offset = range?.offset ?? 0;

      const slice = range
        ? entry.bytes.subarray(
            offset,
            range.length === undefined ? undefined : offset + range.length
          )
        : entry.bytes;

      return Promise.resolve({
        arrayBuffer: () =>
          Promise.resolve(
            slice.buffer.slice(
              slice.byteOffset,
              slice.byteOffset + slice.byteLength
            )
          ),
        body: new ReadableStream<Uint8Array>({
          start(c) {
            c.enqueue(slice);
            c.close();
          },
        }),
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        text: () => Promise.resolve(new TextDecoder().decode(slice)),
        uploaded: entry.uploaded,
      });
    },
    head(key: string) {
      const entry = map.get(key);

      if (!entry) {
        return Promise.resolve(null);
      }

      return Promise.resolve({
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        uploaded: entry.uploaded,
      });
    },
    list(opts?: {
      prefix?: string;
      limit?: number;
      cursor?: string;
      delimiter?: string;
      include?: ("httpMetadata" | "customMetadata")[];
    }) {
      const prefix = opts?.prefix ?? "";
      const matched = [...map.entries()].filter(([k]) => k.startsWith(prefix));

      // Like the real R2 binding, only expose the metadata fields the caller
      // asked for via `include` — list() omits both by default.
      const project = (entry: [string, BindingEntry]) => {
        const obj = toBindingObject(entry);

        return {
          ...obj,
          customMetadata: opts?.include?.includes("customMetadata")
            ? obj.customMetadata
            : undefined,
          httpMetadata: opts?.include?.includes("httpMetadata")
            ? obj.httpMetadata
            : undefined,
        };
      };

      if (opts?.delimiter) {
        const delim = opts.delimiter;
        const objects: ReturnType<typeof toBindingObject>[] = [];
        const delimited = new Set<string>();

        for (const entry of matched) {
          const rest = entry[0].slice(prefix.length);
          const idx = rest.indexOf(delim);

          if (idx === -1) {
            objects.push(project(entry));
          } else {
            delimited.add(prefix + rest.slice(0, idx + delim.length));
          }
        }

        return Promise.resolve({
          cursor: undefined,
          delimitedPrefixes: [...delimited],
          objects,
          truncated: false,
        });
      }

      const objects = matched.map(project);

      return Promise.resolve({
        cursor: undefined,
        delimitedPrefixes: [],
        objects,
        truncated: false,
      });
    },
    async put(
      key: string,
      body: ArrayBuffer | string | ReadableStream<Uint8Array>,
      opts?: {
        httpMetadata?: { contentType?: string };
        customMetadata?: Record<string, string>;
      }
    ) {
      let bytes: Uint8Array;

      if (typeof body === "string") {
        bytes = new TextEncoder().encode(body);
      } else if (body instanceof ReadableStream) {
        const chunks: Uint8Array[] = [];
        let total = 0;
        const reader = body.getReader();

        while (true) {
          // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
          const { value, done } = await reader.read();

          if (done) {
            break;
          }

          if (value) {
            chunks.push(value);
            total += value.byteLength;
          }
        }

        bytes = new Uint8Array(total);
        let offset = 0;

        for (const c of chunks) {
          bytes.set(c, offset);
          offset += c.byteLength;
        }
      } else {
        bytes = new Uint8Array(body);
      }

      counter += 1;

      const entry = {
        bytes,
        customMetadata: opts?.customMetadata,
        etag: `etag-${counter}`,
        httpMetadata: opts?.httpMetadata,
        size: bytes.byteLength,
        uploaded: new Date(),
      };

      map.set(key, entry);

      return {
        customMetadata: entry.customMetadata,
        etag: entry.etag,
        httpMetadata: entry.httpMetadata,
        key,
        size: entry.size,
        uploaded: entry.uploaded,
      };
    },
  };

  return { bucket, map };
};

describe("r2 adapter — Workers binding path", () => {
  test("upload + download via binding", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        binding: bucket as unknown as Parameters<typeof r2>[0] extends {
          binding: infer B;
        }
          ? B
          : never,
      }),
    });

    await files.upload("a.txt", "hello", { contentType: "text/plain" });
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("hello");
    expect(got.type).toBe("text/plain");
  });

  test("download with a range reads only the slice and reports its length", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("r.txt", "0123456789");
    const got = await files.download("r.txt", { range: { end: 4, start: 2 } });
    expect(await got.text()).toBe("234");
    expect(got.size).toBe(3);
  });

  test("download with an open-ended range reads from the offset to EOF", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("r.txt", "0123456789");

    const got = await files.download("r.txt", {
      as: "stream",
      range: { start: 7 },
    });

    expect(got.size).toBe(3);
    expect(await got.text()).toBe("789");
  });

  test("delete + head returning NotFound", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a.txt", "x");
    await files.delete("a.txt");

    try {
      await files.head("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("deleteMany passes the keys to one binding delete() call", async () => {
    const { bucket, map } = fakeBinding();
    const calls: (string | string[])[] = [];
    const remove = bucket.delete.bind(bucket);
    bucket.delete = (keys) => {
      calls.push(keys);

      return remove(keys);
    };

    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");
    const result = await files.delete(["a.txt", "b.txt"]);
    expect(result).toEqual({ results: ["a.txt", "b.txt"] });
    expect(calls).toEqual([["a.txt", "b.txt"]]);
    expect(map.size).toBe(0);
  });

  test("deleteMany short-circuits an empty list without calling the binding", async () => {
    const { bucket } = fakeBinding();
    let calls = 0;
    bucket.delete = () => {
      calls += 1;

      return Promise.resolve();
    };

    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    const result = await files.delete([]);
    expect(result).toEqual({ results: [] });
    expect(calls).toBe(0);
  });

  test("deleteMany sends at most 1000 keys per binding call and scopes a batch error to that batch", async () => {
    const { bucket } = fakeBinding();
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    const batches: string[][] = [];
    bucket.delete = ((batch: string[]) => {
      batches.push(batch);

      return batches.length === 2
        ? Promise.reject(
            Object.assign(new Error("denied"), {
              code: 10_002,
              name: "R2Error",
            })
          )
        : Promise.resolve();
    }) as never;
    const result = await r2({ binding: bucket as never }).deleteMany?.(keys);
    expect(batches.map((batch) => batch.length)).toEqual([1000, 1000, 500]);
    expect(batches[1]?.[0]).toBe("k1000");
    expect(result?.results).toEqual([
      ...keys.slice(0, 1000),
      ...keys.slice(2000),
    ]);
    expect(result?.errors?.map((e) => e.key)).toEqual(keys.slice(1000, 2000));
    expect(result?.errors?.[0]?.error.code).toBe("Unauthorized");
  });

  test("deleteMany sends a repeated key once per binding call but reports each occurrence", async () => {
    const { bucket } = fakeBinding();
    const calls: (string | string[])[] = [];
    bucket.delete = (keys) => {
      calls.push(keys);

      return Promise.resolve();
    };

    const files = new Files({
      adapter: r2({ binding: bucket as never }),
      prefix: "uploads",
    });

    const result = await files.delete(["a.txt", "/a.txt", "b.txt", "a.txt"]);
    expect(calls).toEqual([["uploads/a.txt", "uploads/b.txt"]]);
    expect(result).toEqual({
      results: ["a.txt", "a.txt", "b.txt", "a.txt"],
    });
  });

  test("deleteMany makes no further binding call once the constructor signal aborts", async () => {
    const { bucket } = fakeBinding();
    const controller = new AbortController();
    const keys = Array.from({ length: 2500 }, (_, i) => `k${i}`);
    const calls: (string | string[])[] = [];
    bucket.delete = (batch) => {
      calls.push(batch);

      if (calls.length === 2) {
        controller.abort(new Error("stop"));

        // oxlint-disable-next-line promise/avoid-new -- the binding call is still in flight when the abort lands.
        return new Promise<void>(() => {});
      }

      return Promise.resolve();
    };

    const files = new Files({
      adapter: r2({ binding: bucket as never }),
      signal: controller.signal,
    });

    const result = await files.delete(keys);
    expect(calls.map((batch) => batch.length)).toEqual([1000, 1000]);
    expect(result.results).toEqual(keys.slice(0, 1000));
    expect(result.errors?.map((e) => e.key)).toEqual(keys.slice(1000));
    expect(result.errors?.every((e) => e.error.aborted)).toBe(true);
  });

  test("deleteMany with stopOnError deletes one key at a time and stops at the first failure", async () => {
    const { bucket } = fakeBinding();
    const calls: (string | string[])[] = [];
    bucket.delete = (keys) => {
      calls.push(keys);

      return calls.length === 2
        ? Promise.reject(
            Object.assign(new Error("gone"), { code: 10_007, name: "R2Error" })
          )
        : Promise.resolve();
    };

    const result = await r2({ binding: bucket as never }).deleteMany?.(
      ["a.txt", "b.txt", "c.txt"],
      { stopOnError: true }
    );

    expect(result?.results).toEqual(["a.txt"]);
    expect(result?.errors?.map((e) => e.key)).toEqual(["b.txt"]);
    expect(result?.errors?.[0]?.error.code).toBe("NotFound");
    // The third key is never attempted once the second fails.
    expect(calls).toEqual(["a.txt", "b.txt"]);
  });

  test("exists on the binding path returns true for present keys and false for missing keys", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a.txt", "x");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("exists swallows a NotFound thrown by binding head()", async () => {
    // Happy path: head() returns null. But the runtime can also throw a
    // transport error that mapR2Error classifies as NotFound — the adapter
    // should still report `false` rather than bubble it.
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.head = (() =>
      Promise.reject(
        Object.assign(new Error("vanished"), { name: "R2NotFoundError" })
      )) as never;
    await expect(files.exists("a.txt")).resolves.toBe(false);
  });

  test("exists rethrows non-NotFound errors from binding head()", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.head = (() =>
      Promise.reject(
        Object.assign(new Error("auth"), { code: 10_003, name: "R2Error" })
      )) as never;

    try {
      await files.exists("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("head() maps a non-NotFound error thrown by binding head()", async () => {
    // Distinct from the `exists` cases above: this drives the failure
    // through head() itself, whose catch wraps the error via mapR2Error.
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.head = (() =>
      Promise.reject(
        Object.assign(new Error("auth"), { code: 10_003, name: "R2Error" })
      )) as never;

    try {
      await files.head("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
      expect((error as FilesError).message).toBe("auth");
    }
  });

  test("copy round-trips body since binding has no native copy", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("from.txt", "payload", { contentType: "text/plain" });
    await files.copy("from.txt", "to.txt");
    const got = await files.download("to.txt");
    expect(await got.text()).toBe("payload");
    expect(got.type).toBe("text/plain");
  });

  test("url() with responseContentDisposition on a plain binding throws Unsupported", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a.txt", "x");

    try {
      await files.url("a.txt", { responseContentDisposition: "attachment" });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unsupported");
      expect((error as FilesError).message).toMatch(/HTTP credentials/u);
    }

    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("signedUploadUrl from a plain binding throws Unsupported", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.signedUploadUrl("a.txt", { expiresIn: 60 });
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unsupported");
    }
  });

  test("url() from a plain binding (no publicBaseUrl, no HTTP creds) throws Unsupported", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.url("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unsupported");
      expect((error as FilesError).message).toMatch(
        /publicBaseUrl|HTTP credentials/u
      );
    }
  });

  test("url() from a binding with publicBaseUrl returns the configured URL", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        binding: bucket as never,
        publicBaseUrl: "https://pub.r2.dev",
      }),
    });

    expect(files.capabilities.publicUrl).toBe(true);
    expect(files.capabilities.signedUrl.supported).toBe(false);
    expect(await files.url("a.txt")).toBe("https://pub.r2.dev/a.txt");
  });

  test("url() with expiresIn on a binding without HTTP creds throws instead of returning the permanent link", async () => {
    const { bucket } = fakeBinding();

    const adapter = r2({
      binding: bucket as never,
      publicBaseUrl: "https://pub.r2.dev",
    });

    // Through Files, the core gate refuses before the adapter is reached.
    await expect(
      new Files({ adapter }).url("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/expiresIn/u),
    });
    // Called directly, the adapter refuses too, with the hybrid-mode hint —
    // with or without a publicBaseUrl.
    await Promise.all(
      [adapter, r2({ binding: bucket as never })].map((direct) =>
        expect(direct.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject({
          code: "Unsupported",
          message: expect.stringMatching(
            /^r2 binding: an expiring url\(\) \(`expiresIn`\) requires signing.*HTTP credentials/u
          ),
        })
      )
    );
  });

  test("hybrid: binding + HTTP creds enables signed url() while reads still go through the binding", async () => {
    const { bucket, map } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    await files.upload("a.txt", "via-binding", { contentType: "text/plain" });
    // Read goes through the binding (no AWS SDK call would succeed here
    // since the test runner has no real R2 endpoint anyway).
    expect(map.has("a.txt")).toBe(true);
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("via-binding");
    // url() falls back to the lazy-loaded HTTP signer.
    const url = await files.url("a.txt", { expiresIn: 60 });
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("a.txt");
  });

  test("signedUrl capability: plain binding unsupported; hybrid and HTTP carry the SigV4 one-week cap", async () => {
    const { bucket } = fakeBinding();

    const cap = {
      contentType: true,
      disposition: true,
      expiry: "exact",
      maxExpiresIn: 604_800,
      supported: true,
    } as const;

    expect(
      new Files({ adapter: r2({ binding: bucket as never }) }).capabilities
        .signedUrl
    ).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });

    const hybrid = r2({
      accessKeyId: "K",
      accountId: "ACCT",
      binding: bucket as never,
      bucket: "uploads",
      secretAccessKey: "S",
    });

    expect(new Files({ adapter: hybrid }).capabilities.signedUrl).toEqual(cap);
    await expect(
      hybrid.url("a.txt", { expiresIn: 604_801 })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(
      new Files({ adapter: makeAdapter() }).capabilities.signedUrl
    ).toEqual(cap);
    expect(
      new Files({
        adapter: r2({
          accessKeyId: "K",
          accountId: "ACCT",
          bucket: "uploads",
          client: "fetch",
          secretAccessKey: "S",
        }),
      }).capabilities.signedUrl
    ).toEqual(cap);
  });

  test("signedUpload capability: maxSize is never enforced (R2 has no POST Object); a plain binding can't sign", () => {
    const { bucket } = fakeBinding();

    // Every signing mode: a presigned PUT binding Content-Type, SigV4-capped,
    // with `maxSize` off even on the aws-sdk engine that could POST-policy it.
    const cap = {
      contentType: true,
      maxExpiresIn: 604_800,
      maxSize: false,
      supported: true,
    };

    expect(
      new Files({ adapter: r2({ binding: bucket as never }) }).capabilities
        .signedUpload
    ).toEqual({ contentType: false, maxSize: false, supported: false });

    const hybrid = r2({
      accessKeyId: "K",
      accountId: "ACCT",
      binding: bucket as never,
      bucket: "uploads",
      secretAccessKey: "S",
    });

    expect(new Files({ adapter: hybrid }).capabilities.signedUpload).toEqual(
      cap
    );
    expect(
      new Files({ adapter: makeAdapter() }).capabilities.signedUpload
    ).toEqual(cap);
    expect(
      new Files({
        adapter: r2({
          accessKeyId: "K",
          accountId: "ACCT",
          bucket: "uploads",
          client: "fetch",
          secretAccessKey: "S",
        }),
      }).capabilities.signedUpload
    ).toEqual(cap);
  });

  test("binding upload carries cacheControl in httpMetadata", async () => {
    const { bucket } = fakeBinding();
    const seen: unknown[] = [];
    const put = bucket.put.bind(bucket);
    bucket.put = (key, body, opts) => {
      seen.push(opts);

      return put(key, body, opts);
    };

    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("c.txt", "x", {
      cacheControl: "max-age=60",
      contentType: "text/plain",
    });
    expect(seen).toEqual([
      {
        httpMetadata: { cacheControl: "max-age=60", contentType: "text/plain" },
      },
    ]);
  });

  test("binding declares range/delimiter/metadata/cacheControl but no server-side copy or progress", () => {
    const { bucket } = fakeBinding();
    expect(
      new Files({ adapter: r2({ binding: bucket as never }) }).capabilities
    ).toMatchObject({
      cacheControl: true,
      delimiter: "any",
      metadata: true,
      publicUrl: false,
      rangeRead: true,
      resumable: false,
      serverSideCopy: false,
      uploadProgress: false,
    });
  });

  test("HTTP (aws-sdk) inherits the s3 engine's declaration apart from maxSize", () => {
    expect(new Files({ adapter: makeAdapter() }).capabilities).toMatchObject({
      cacheControl: true,
      delimiter: "any",
      metadata: true,
      publicUrl: false,
      rangeRead: true,
      resumable: true,
      serverSideCopy: true,
      uploadProgress: true,
    });
  });

  test("hybrid: endpoint override is honored by the signing fallback", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        endpoint: "https://acct.eu.r2.cloudflarestorage.com",
        secretAccessKey: "S",
      }),
    });

    await files.upload("a.txt", "via-binding");
    const url = await files.url("a.txt", { expiresIn: 60 });
    expect(url).toContain("acct.eu.r2.cloudflarestorage.com");
    expect(url).toContain("X-Amz-Signature=");
  });

  test("hybrid: endpoint override stands in for accountId", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        binding: bucket as never,
        bucket: "uploads",
        endpoint: "https://acct.eu.r2.cloudflarestorage.com",
        secretAccessKey: "S",
      }),
    });

    await files.upload("a.txt", "via-binding");
    const url = await files.url("a.txt", { expiresIn: 60 });
    expect(url).toContain("acct.eu.r2.cloudflarestorage.com");
    expect(url).toContain("X-Amz-Signature=");
  });

  test("hybrid: responseContentDisposition forces signing through publicBaseUrl", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    // Without disposition: publicBaseUrl wins.
    expect(await files.url("a.txt")).toBe("https://pub.r2.dev/a.txt");

    // With disposition: signing wins.
    const signed = await files.url("a.txt", {
      responseContentDisposition: "attachment",
    });

    expect(signed).toContain("X-Amz-Signature=");
    expect(signed).toContain("response-content-disposition=attachment");
  });

  test("hybrid: responseContentType forces signing through publicBaseUrl", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    const signed = new URL(
      await files.url("a.pdf", { responseContentType: "application/pdf" })
    );

    expect(signed.searchParams.get("X-Amz-Signature")).toBeTruthy();
    expect(signed.searchParams.get("response-content-type")).toBe(
      "application/pdf"
    );
  });

  test("a plain binding refuses responseContentType, even with publicBaseUrl", async () => {
    const { bucket } = fakeBinding();

    const adapter = r2({
      binding: bucket as never,
      publicBaseUrl: "https://pub.r2.dev",
    });

    await expect(
      new Files({ adapter }).url("a.pdf", {
        responseContentType: "application/pdf",
      })
    ).rejects.toMatchObject({ code: "Unsupported" });
    // Called directly, the adapter still won't hand back the permanent link.
    await expect(
      adapter.url("a.pdf", { responseContentType: "application/pdf" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining(
        "`responseContentType` requires signing"
      ),
    });
  });

  test("hybrid: signedUploadUrl works with binding + HTTP creds", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    const out = await files.signedUploadUrl("a.txt", {
      contentType: "text/plain",
      expiresIn: 60,
    });

    expect(out.method).toBe("PUT");

    if (out.method === "PUT") {
      expect(out.url).toContain("X-Amz-Signature=");
    }
  });

  test("hybrid: signedUploadUrl with maxSize throws — R2 has no POST policy", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, maxSize: 5_000_000 })
    ).rejects.toThrow(/maxSize.*not supported/u);
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1 })
    ).rejects.toThrow(/minSize.*not supported/u);
  });

  test("hybrid: url() falls back to HTTP signing when no publicBaseUrl is set", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        secretAccessKey: "S",
      }),
    });

    const url = await files.url("a.txt");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("X-Amz-Expires=3600");
  });

  test("hybrid: publicBaseUrl wins over HTTP signing fallback", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    expect(files.capabilities.publicUrl).toBe(true);
    expect(await files.url("a.txt")).toBe("https://pub.r2.dev/a.txt");
  });

  test("hybrid: an explicit expiresIn forces signing through publicBaseUrl", async () => {
    const { bucket } = fakeBinding();

    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        binding: bucket as never,
        bucket: "uploads",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    const signed = await files.url("a.txt", { expiresIn: 90 });
    expect(signed).toStartWith("https://acct.r2.cloudflarestorage.com/");
    expect(signed).toContain("X-Amz-Signature=");
    expect(signed).toContain("X-Amz-Expires=90");
  });

  test("upload via binding accepts Uint8Array, ArrayBuffer, Blob, ReadableStream", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("u8.bin", new Uint8Array([1, 2, 3]));
    await files.upload("ab.bin", new Uint8Array([1, 2, 3, 4]).buffer);
    await files.upload(
      "blob.bin",
      new Blob([new Uint8Array([1, 2])], { type: "image/png" })
    );
    await files.upload(
      "stream.bin",
      new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array([1, 2, 3, 4, 5]));
          c.close();
        },
      })
    );
    const list = await files.list();
    const keys = list.items.map((i) => i.key).toSorted();
    expect(keys).toEqual(["ab.bin", "blob.bin", "stream.bin", "u8.bin"]);
  });

  test("upload with ArrayBufferView body normalizes correctly", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    const view = new DataView(new Uint8Array([1, 2, 3, 4]).buffer);
    const result = await files.upload("v.bin", view);
    expect(result.size).toBe(4);
  });

  test("binding list filters by prefix and maps StoredFiles", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a/1.txt", "1", { contentType: "text/plain" });
    await files.upload("a/2.txt", "2", { contentType: "text/plain" });
    await files.upload("b/3.txt", "3", { contentType: "text/plain" });
    const out = await files.list({ prefix: "a/" });
    expect(out.items.map((i) => i.key).toSorted()).toEqual([
      "a/1.txt",
      "a/2.txt",
    ]);
  });

  test("binding list reports the stored content type and custom metadata, matching head()", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("m/report.csv", "a,b", {
      contentType: "text/csv",
      metadata: { source: "test" },
    });
    const out = await files.list({ prefix: "m/" });
    expect(out.items).toHaveLength(1);
    expect(out.items[0]?.contentType).toBe("text/csv");
    expect(out.items[0]?.metadata).toEqual({ source: "test" });
    const head = await files.head("m/report.csv");
    expect(out.items[0]).toEqual(head);
  });

  test("binding list with a delimiter returns delimitedPrefixes", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a/1.txt", "1", { contentType: "text/plain" });
    await files.upload("a/b/2.txt", "2", { contentType: "text/plain" });
    await files.upload("a/c/3.txt", "3", { contentType: "text/plain" });
    const out = await files.list({ delimiter: "/", prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(out.prefixes?.toSorted()).toEqual(["a/b/", "a/c/"]);
  });

  test("binding list caps limit at the 1000 the binding accepts", async () => {
    const { bucket } = fakeBinding();
    const limits: (number | undefined)[] = [];

    const strict = {
      ...bucket,
      // workerd refuses a larger limit instead of clamping it as S3 does.
      list: (opts?: { limit?: number }) => {
        limits.push(opts?.limit);

        if (opts?.limit !== undefined && opts.limit > 1000) {
          throw new Error(
            "list: MaxKeys params must be positive integer <= 1000. (10022)"
          );
        }

        return bucket.list(opts);
      },
    };

    const files = new Files({ adapter: r2({ binding: strict as never }) });
    await files.upload("a.txt", "1");
    const page = await files.list({ limit: 5000 });
    expect(page.items.map((item) => item.key)).toEqual(["a.txt"]);
    await files.list({ limit: 10 });
    await files.list();
    expect(limits).toEqual([1000, 10, undefined]);
  });

  test("binding copy throws NotFound when source is missing", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.copy("missing.txt", "dest.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("binding download as stream returns a streaming StoredFile", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("a.txt", "stream-me", { contentType: "text/plain" });
    const got = await files.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        chunks.push(value);
      }
    }

    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    expect(total).toBe("stream-me".length);
  });

  test("binding upload error is mapped to Provider via mapR2Error", async () => {
    const { bucket } = fakeBinding();
    bucket.put = (() => Promise.reject(new Error("put failed"))) as never;
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.upload("a.txt", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("put failed");
    }
  });

  test("binding head and list return plain metadata without calling get()", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("x/1.txt", "first", {
      contentType: "text/plain",
      metadata: { a: "b" },
    });
    let gets = 0;
    const originalGet = bucket.get;
    bucket.get = ((...args: Parameters<typeof originalGet>) => {
      gets += 1;

      return originalGet(...args);
    }) as never;

    const expected = {
      contentType: "text/plain",
      etag: expect.any(String),
      key: "x/1.txt",
      lastModified: expect.any(Number),
      metadata: { a: "b" },
      size: 5,
    };

    expect(await files.head("x/1.txt")).toEqual(expected);
    const out = await files.list({ prefix: "x/" });
    expect(out.items).toEqual([expected]);
    expect(gets).toBe(0);
  });

  test("binding copy maps put errors via mapR2Error", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    await files.upload("from.txt", "x");
    const originalPut = bucket.put;
    bucket.put = (() => Promise.reject(new Error("put failed"))) as never;

    try {
      await files.copy("from.txt", "to.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("put failed");
    } finally {
      bucket.put = originalPut;
    }
  });

  test("binding upload error: existing FilesError passes through unchanged", async () => {
    const { bucket } = fakeBinding();
    const original = new FilesError("Conflict", "already exists");
    bucket.put = (() => Promise.reject(original)) as never;
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.upload("a.txt", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBe(original);
    }
  });

  test("binding download throws NotFound when key is missing", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });

    try {
      await files.download("missing.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  // Cloudflare's published table:
  // https://developers.cloudflare.com/r2/api/error-codes/
  test.each([
    [10_002, "Unauthorized"],
    [10_003, "Unauthorized"],
    [10_018, "Unauthorized"],
    [10_035, "Unauthorized"],
    [10_006, "NotFound"],
    [10_007, "NotFound"],
    [10_024, "NotFound"],
    [10_008, "Conflict"],
    [10_031, "Conflict"],
    [10_039, "Provider"],
    [10_001, "Provider"],
  ] as const)(
    "mapR2Error classifies R2 binding error code %d as %s",
    async (code, expected) => {
      const { bucket } = fakeBinding();
      const files = new Files({ adapter: r2({ binding: bucket as never }) });
      bucket.delete = (() =>
        Promise.reject(
          Object.assign(new Error(`code ${code}`), { code, name: "R2Error" })
        )) as never;

      try {
        await files.delete("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe(expected);
        expect((error as FilesError).message).toBe(`code ${code}`);
      }
    }
  );

  // workerd throws a plain `Error` for a failed binding call: the R2 code
  // is only at the end of the message ("<action>: <text> (<code>)"), as
  // Cloudflare's error-codes page documents, with no `code` property.
  test.each([
    ["get: The specified bucket does not exist. (10006)", "NotFound"],
    ["put: A pre-condition was not met. (10031)", "Conflict"],
    ["get: Access Denied (10003)", "Unauthorized"],
    ["put: We encountered an internal error. (10001)", "Provider"],
    ["put: no code at the end (10003) here", "Provider"],
  ] as const)(
    "mapR2Error reads the R2 code from the end of a plain Error's message: %s",
    async (message, expected) => {
      const { bucket } = fakeBinding();
      const files = new Files({ adapter: r2({ binding: bucket as never }) });
      bucket.delete = (() => Promise.reject(new Error(message))) as never;
      await expect(files.delete("a.txt", { retries: 0 })).rejects.toMatchObject(
        { code: expected, message }
      );
    }
  );

  test("a range past the end reported only in the message (10039) is permanent, not retried", async () => {
    const { bucket } = fakeBinding();
    let gets = 0;
    bucket.get = (() => {
      gets += 1;

      return Promise.reject(
        new Error("get: The requested range is not satisfiable (10039)")
      );
    }) as never;

    const files = new Files({
      adapter: r2({ binding: bucket as never }),
      retries: 3,
    });

    await expect(
      files.download("small.txt", { range: { start: 20 } })
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    expect(gets).toBe(1);
  });

  test("a range past the end of the object (10039 InvalidRange) is a permanent Provider error, not retried", async () => {
    const { bucket } = fakeBinding();
    let gets = 0;
    bucket.get = (() => {
      gets += 1;

      return Promise.reject(
        Object.assign(
          new Error("get: The requested range is not satisfiable (10039)"),
          {
            code: 10_039,
            name: "Error",
          }
        )
      );
    }) as never;

    const files = new Files({
      adapter: r2({ binding: bucket as never }),
      retries: 3,
    });

    await expect(
      files.download("small.txt", { range: { start: 20 } })
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    expect(gets).toBe(1);
    // Recognized by name too, and other Provider failures stay retryable.
    bucket.delete = (() =>
      Promise.reject(
        Object.assign(new Error("bad range"), { name: "InvalidRange" })
      )) as never;
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      permanent: true,
    });
    bucket.delete = (() =>
      Promise.reject(
        Object.assign(new Error("internal"), { code: 10_001, name: "R2Error" })
      )) as never;
    await expect(files.delete("a.txt", { retries: 0 })).rejects.toMatchObject({
      code: "Provider",
      permanent: false,
    });
  });

  test("exists() rejects with Unauthorized on bad credentials (10002) instead of reporting false", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.head = (() =>
      Promise.reject(
        Object.assign(new Error("head: Unauthorized"), {
          code: 10_002,
          name: "R2Error",
        })
      )) as never;
    await expect(files.exists("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("mapR2Error: NoSuchKey code 10007 maps to NotFound, so exists() is false", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.head = (() =>
      Promise.reject(
        Object.assign(new Error("head: NoSuchKey"), {
          code: 10_007,
          name: "R2Error",
        })
      )) as never;
    await expect(files.exists("a.txt")).resolves.toBe(false);
  });

  test("mapR2Error: precondition code 10031 maps to Conflict", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.put = (() =>
      Promise.reject(
        Object.assign(new Error("precondition failed"), {
          code: 10_031,
          name: "R2Error",
        })
      )) as never;

    try {
      await files.upload("a.txt", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Conflict");
    }
  });

  test("mapR2Error: name NotFound maps to NotFound (e.g. propagated by put)", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.list = (() =>
      Promise.reject(
        Object.assign(new Error("missing"), { name: "R2NotFoundError" })
      )) as never;

    try {
      await files.list();
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("binding download wraps non-null get() errors via mapR2Error", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.get = (() =>
      Promise.reject(
        Object.assign(new Error("internal"), { code: 10_000, name: "R2Error" })
      )) as never;

    try {
      await files.download("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("internal");
    }
  });

  test("binding copy wraps get() errors via mapR2Error", async () => {
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.get = (() =>
      Promise.reject(
        Object.assign(new Error("forbidden"), {
          code: 10_004,
          name: "Forbidden",
        })
      )) as never;

    try {
      await files.copy("a.txt", "b.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
      expect((error as FilesError).message).toBe("forbidden");
    }
  });

  test("binding download of a body-less object yields empty bytes", async () => {
    // R2ObjectBody normally carries a `body`, but the mapper defends against
    // a get() result that lacks one: the StoredFile resolves to empty bytes
    // rather than throwing or hanging.
    const { bucket } = fakeBinding();
    const files = new Files({ adapter: r2({ binding: bucket as never }) });
    bucket.get = (() =>
      Promise.resolve({
        customMetadata: undefined,
        etag: "etag-x",
        httpMetadata: { contentType: "text/plain" },
        key: "a.txt",
        size: 4,
        uploaded: new Date(0),
      })) as never;
    const got = await files.download("a.txt");
    expect(got.key).toBe("a.txt");
    expect(got.size).toBe(4);
    expect(await got.text()).toBe("");
    const buffer = await got.arrayBuffer();
    expect(buffer.byteLength).toBe(0);
  });
});

describe("r2 resumable uploads (HTTP path delegates to the lazy s3 driver)", () => {
  const FIVE_MIB = 5 * 1024 * 1024;
  const s3Mock = mockClient(S3Client);
  beforeEach(() => s3Mock.reset());
  afterEach(() => s3Mock.reset());

  test("fresh upload drives S3 multipart through the lazy wrapper", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: FIVE_MIB + 10 });
    const files = new Files({ adapter: makeAdapter() });
    const control = new UploadControl();

    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      {
        control,
        multipart: { partSize: FIVE_MIB },
      }
    );

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(control.status).toBe("completed");
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(2);
    expect(control.session?.provider).toBe("s3");
  });

  test("resume adopts the token and uploads only missing parts", async () => {
    s3Mock.on(ListPartsCommand).resolves({
      IsTruncated: false,
      Parts: [{ ETag: '"p1"', PartNumber: 1, Size: FIVE_MIB }],
    });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p2"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: FIVE_MIB + 10 });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "big.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "u1",
    };

    const files = new Files({ adapter: makeAdapter() });

    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      { control: UploadControl.from(token), multipart: { partSize: FIVE_MIB } }
    );

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(1);
  });

  test("abort discards the multipart upload through the wrapper", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    const files = new Files({ adapter: makeAdapter() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
      control,
      multipart: { concurrency: 1, partSize: FIVE_MIB },
      onProgress: ({ loaded }) => {
        if (loaded >= FIVE_MIB && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
  });

  test("the Workers binding path has no resumableUpload (throws unsupported)", async () => {
    const bucket = {
      delete: () => Promise.resolve(),
      get: () => Promise.resolve(null),
      head: () => Promise.resolve(null),
      list: () => Promise.resolve({ objects: [], truncated: false }),
      put: () => Promise.resolve({}),
    };

    const files = new Files({
      adapter: r2({
        binding: bucket as unknown as Parameters<typeof r2>[0] extends {
          binding: infer B;
        }
          ? B
          : never,
        bucket: "uploads",
      }),
    });

    await expect(
      files.upload("x.bin", "data", { control: new UploadControl() })
    ).rejects.toThrow(/not supported/iu);
  });
});

const makeFetchAdapter = (fake = makeFakeS3()) => ({
  adapter: r2({
    accessKeyId: "K",
    accountId: "ACCT",
    bucket: "uploads",
    client: "fetch",
    fetch: fake.fetchImpl,
    secretAccessKey: "S",
  }),
  fake,
});

describe('r2 adapter — HTTP path with client: "fetch"', () => {
  test("identifies as r2-http-fetch with an AwsClient raw and no multipart", () => {
    const { adapter } = makeFetchAdapter();
    expect(adapter.name).toBe("r2-http-fetch");
    expect(adapter.raw).toBeInstanceOf(AwsClient);
    expect(adapter.resumableUpload).toBeUndefined();
    const files = new Files({ adapter });
    expect(files.capabilities.resumable).toBe(false);
    expect(files.capabilities.signedUrl.supported).toBe(true);
    // Single buffered PUT: no native progress hook.
    expect(files.capabilities.uploadProgress).toBe(false);
  });

  test("round-trips uploads and downloads against the R2 S3 endpoint", async () => {
    const { adapter, fake } = makeFetchAdapter();
    const files = new Files({ adapter });
    await files.upload("hello.txt", "hi from fetch", {
      contentType: "text/plain",
    });
    const put = fake.requests[0] as Request;
    expect(new URL(put.url).hostname).toBe("acct.r2.cloudflarestorage.com");
    expect(new URL(put.url).pathname).toBe("/uploads/hello.txt");
    const file = await files.download("hello.txt");
    expect(await file.text()).toBe("hi from fetch");
    await files.delete("hello.txt");
    expect(await files.exists("hello.txt")).toBe(false);
  });

  test("bulk deletes fan out per key (no native deleteMany)", async () => {
    const { adapter, fake } = makeFetchAdapter();
    const files = new Files({ adapter });
    await files.upload("b/1.txt", "1");
    await files.upload("b/2.txt", "2");
    const result = await files.delete(["b/1.txt", "b/2.txt"]);
    expect(result.results).toEqual(["b/1.txt", "b/2.txt"]);
    expect(fake.store.size).toBe(0);
  });

  test("url() presigns without any @aws-sdk import", async () => {
    const { adapter } = makeFetchAdapter();
    const files = new Files({ adapter });
    const url = await files.url("a.txt");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("X-Amz-Expires=3600");
    expect(url).toContain("acct.r2.cloudflarestorage.com/uploads/a.txt");
  });

  test("endpoint override routes fetch-client requests and url() to the custom host", async () => {
    const fake = makeFakeS3();

    const adapter = r2({
      accessKeyId: "K",
      accountId: "ACCT",
      bucket: "uploads",
      client: "fetch",
      endpoint: "https://acct.eu.r2.cloudflarestorage.com",
      fetch: fake.fetchImpl,
      secretAccessKey: "S",
    });

    const files = new Files({ adapter });
    await files.upload("hello.txt", "hi");
    const put = fake.requests[0] as Request;
    expect(new URL(put.url).hostname).toBe("acct.eu.r2.cloudflarestorage.com");
    const url = await files.url("hello.txt");
    expect(url).toContain("acct.eu.r2.cloudflarestorage.com/uploads/hello.txt");
  });

  test("publicBaseUrl is honored by url()", async () => {
    const files = new Files({
      adapter: r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        client: "fetch",
        publicBaseUrl: "https://pub.r2.dev",
        secretAccessKey: "S",
      }),
    });

    expect(files.capabilities.publicUrl).toBe(true);
    expect(await files.url("a.txt")).toBe("https://pub.r2.dev/a.txt");
    // An explicit expiresIn still presigns.
    const signed = await files.url("a.txt", { expiresIn: 90 });
    expect(signed).toStartWith("https://acct.r2.cloudflarestorage.com/");
    expect(signed).toContain("X-Amz-Expires=90");
  });

  test("signedUploadUrl works, and maxSize throws the R2-specific error", async () => {
    const { adapter } = makeFetchAdapter();
    const files = new Files({ adapter });

    const out = await files.signedUploadUrl("up.bin", {
      contentType: "image/png",
      expiresIn: 60,
    });

    expect(out.method).toBe("PUT");

    if (out.method === "PUT") {
      expect(out.url).toContain("X-Amz-Signature=");
      expect(out.headers).toEqual({ "Content-Type": "image/png" });
    }

    await expect(
      files.signedUploadUrl("up.bin", { expiresIn: 60, maxSize: 1024 })
    ).rejects.toThrow(/maxSize.*not supported.*R2/su);
    await expect(
      files.signedUploadUrl("up.bin", { expiresIn: 60, minSize: 1 })
    ).rejects.toThrow(/minSize.*not supported.*R2/su);
  });

  test("signedUploadUrl with maxSize rejects asynchronously on a direct adapter call", async () => {
    const { adapter } = makeFetchAdapter();
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = adapter.signedUploadUrl?.("up.bin", {
        expiresIn: 60,
        maxSize: 1024,
      });
    }).not.toThrow();
    await expect(pending).rejects.toThrow(/maxSize.*not supported/u);
  });

  test("multipart uploads throw instead of silently buffering", async () => {
    const { adapter } = makeFetchAdapter();
    const files = new Files({ adapter });
    await expect(
      files.upload("big.bin", "x", { multipart: true })
    ).rejects.toThrow(/multipart uploads are not supported/u);
  });

  test("falls back to R2_* env credentials", async () => {
    const old = {
      accessKeyId: process.env.R2_ACCESS_KEY_ID,
      accountId: process.env.R2_ACCOUNT_ID,
      secretAccessKey: process.env.R2_SECRET_ACCESS_KEY,
    };

    process.env.R2_ACCOUNT_ID = "envacct";
    process.env.R2_ACCESS_KEY_ID = "ENVKEY";
    process.env.R2_SECRET_ACCESS_KEY = "ENVSECRET";

    try {
      const adapter = r2({ bucket: "uploads", client: "fetch" });
      const url = await adapter.url("a.txt");
      expect(url).toContain("envacct.r2.cloudflarestorage.com");
      expect(url).toContain("X-Amz-Credential=ENVKEY");
    } finally {
      process.env.R2_ACCOUNT_ID = old.accountId ?? "";
      process.env.R2_ACCESS_KEY_ID = old.accessKeyId ?? "";
      process.env.R2_SECRET_ACCESS_KEY = old.secretAccessKey ?? "";

      if (!old.accountId) {
        delete process.env.R2_ACCOUNT_ID;
      }

      if (!old.accessKeyId) {
        delete process.env.R2_ACCESS_KEY_ID;
      }

      if (!old.secretAccessKey) {
        delete process.env.R2_SECRET_ACCESS_KEY;
      }
    }
  });
});

// Swap a global for the duration of a test. Omit `value` to remove it, so
// tests can simulate a runtime without `navigator` at all.
const stubGlobal = (name: string, value?: unknown) => {
  const target = globalThis as Record<string, unknown>;
  const original = Object.getOwnPropertyDescriptor(globalThis, name);

  if (value === undefined) {
    // oxlint-disable-next-line no-dynamic-delete
    delete target[name];
  } else {
    Object.defineProperty(globalThis, name, { configurable: true, value });
  }

  return () => {
    if (original) {
      Object.defineProperty(globalThis, name, original);
    } else {
      // oxlint-disable-next-line no-dynamic-delete
      delete target[name];
    }
  };
};

// Stands in for a constructor-shaped global (`WebSocketPair`, `DOMParser`);
// the detection only checks `typeof === "function"`.
const fakeGlobalFn = () => null;

describe("r2 adapter — HTTP client default on Cloudflare Workers", () => {
  test("defaults to the fetch engine on workerd (aws-sdk needs DOMParser)", () => {
    const restore = stubGlobal("navigator", {
      userAgent: "Cloudflare-Workers",
    });

    try {
      const adapter = makeAdapter();
      expect(adapter.name).toBe("r2-http-fetch");
    } finally {
      restore();
    }
  });

  test("falls back to WebSocketPair only when navigator is absent (no_global_navigator / pre-2022-03-21 compat)", () => {
    const restoreNavigator = stubGlobal("navigator");
    const restorePair = stubGlobal("WebSocketPair", fakeGlobalFn);

    try {
      const adapter = makeAdapter();
      expect(adapter.name).toBe("r2-http-fetch");
    } finally {
      restorePair();
      restoreNavigator();
    }
  });

  test("ignores a WebSocketPair shim when navigator says this is not workerd (Miniflare v2 on Node)", () => {
    const restoreNavigator = stubGlobal("navigator", {
      userAgent: "Node.js/22",
    });

    const restorePair = stubGlobal("WebSocketPair", fakeGlobalFn);

    try {
      const adapter = makeAdapter();
      expect(adapter.name).toBe("r2-http");
    } finally {
      restorePair();
      restoreNavigator();
    }
  });

  test("keeps the aws-sdk default on workerd when DOMParser is polyfilled", () => {
    const restoreNavigator = stubGlobal("navigator", {
      userAgent: "Cloudflare-Workers",
    });

    const restoreParser = stubGlobal("DOMParser", fakeGlobalFn);

    try {
      const adapter = makeAdapter();
      expect(adapter.name).toBe("r2-http");
    } finally {
      restoreParser();
      restoreNavigator();
    }
  });

  test('an explicit client: "aws-sdk" still wins on workerd', () => {
    const restore = stubGlobal("navigator", {
      userAgent: "Cloudflare-Workers",
    });

    try {
      const adapter = r2({
        accessKeyId: "K",
        accountId: "ACCT",
        bucket: "uploads",
        client: "aws-sdk",
        secretAccessKey: "S",
      });

      expect(adapter.name).toBe("r2-http");
    } finally {
      restore();
    }
  });

  test("defaults to the aws-sdk engine everywhere else", () => {
    const adapter = makeAdapter();
    expect(adapter.name).toBe("r2-http");
  });
});
