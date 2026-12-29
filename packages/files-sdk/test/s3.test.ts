import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { Readable } from "node:stream";

import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CopyObjectCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  ListPartsCommand,
  NoSuchKey,
  NotFound,
  PutObjectCommand,
  S3Client,
  UploadPartCommand,
  UploadPartCopyCommand,
} from "@aws-sdk/client-s3";
import { sdkStreamMixin } from "@smithy/util-stream";
import { mockClient } from "aws-sdk-client-mock";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type {
  AdapterUploadOptions,
  ResumableUploadSession,
} from "../src/index.js";
import { loadLibStorage } from "../src/s3/core.js";
import { mapS3Error, s3 } from "../src/s3/index.js";
import type { S3Adapter } from "../src/s3/index.js";

const s3Mock = mockClient(S3Client);

// Stub @aws-sdk/lib-storage so the multipart/progress path is deterministic
// without a real multipart upload. Imported lazily by the adapter, so it's only
// pulled in when an upload needs progress, multipart, or an unsized stream. The
// static fields let tests assert how the adapter constructed the Upload.
type ProgressListener = (p: { loaded?: number; total?: number }) => void;

interface UploadOpts {
  client?: S3Client;
  params?: { Body?: unknown };
  partSize?: number;
  queueSize?: number;
}

class FakeUpload {
  static instances = 0;
  static lastOptions: UploadOpts | undefined;
  static aborted = 0;
  static completed = 0;
  static reset(): void {
    FakeUpload.instances = 0;
    FakeUpload.lastOptions = undefined;
    FakeUpload.aborted = 0;
    FakeUpload.completed = 0;
  }
  #listeners: ProgressListener[] = [];
  constructor(options: UploadOpts) {
    FakeUpload.instances += 1;
    FakeUpload.lastOptions = options;
  }
  on(event: string, listener: ProgressListener): void {
    if (event === "httpUploadProgress") {
      this.#listeners.push(listener);
    }
  }
  done(): Promise<{ ETag: string }> {
    FakeUpload.completed += 1;

    for (const notify of this.#listeners) {
      notify({ loaded: 5, total: 10 });
      notify({ loaded: 10, total: 10 });
    }

    return Promise.resolve({ ETag: '"progress-etag"' });
  }
  abort(): Promise<void> {
    FakeUpload.aborted += 1;
    this.#listeners = [];

    return Promise.resolve();
  }
}

mock.module("@aws-sdk/lib-storage", () => ({ Upload: FakeUpload }));

beforeEach(() => {
  s3Mock.reset();
  FakeUpload.reset();
});

afterEach(() => {
  s3Mock.reset();
});

const streamBody = (bytes: Uint8Array | string) => {
  const buf =
    typeof bytes === "string"
      ? Buffer.from(bytes, "utf-8")
      : Buffer.from(bytes);

  return sdkStreamMixin(Readable.from(buf));
};

const firstCall = <T extends { args: unknown[] }>(calls: T[]): T => {
  const [first] = calls;

  if (!first) {
    throw new Error("expected at least one call");
  }

  return first;
};

const sendOptionsOf = (call: {
  args: unknown[];
}): { abortSignal?: AbortSignal } | undefined =>
  (call.args as [unknown, { abortSignal?: AbortSignal }?])[1];

const requireNativeConditional = (
  adapter: S3Adapter
): Required<NonNullable<S3Adapter["conditional"]>> => {
  const { conditional } = adapter;

  const {
    copy,
    create,
    delete: remove,
    exactRead,
    replace,
  } = conditional ?? {};

  if (!copy || !create || !remove || !exactRead || !replace) {
    throw new Error("expected the native AWS S3 conditional primitives");
  }

  return {
    copy,
    create,
    delete: remove,
    exactRead,
    replace,
  };
};

// Swap the client's credential provider for one that fails, so the
// presigner itself rejects (the SigV4 expiry cap is checked before it runs).
const failPresigner = (adapter: S3Adapter): void => {
  Object.assign(adapter.raw.config, {
    credentials: () => Promise.reject(new Error("no credentials")),
  });
};

// oxlint-disable-next-line eslint/no-template-curly-in-string -- S3's own placeholder, not a template
const POST_FILENAME = "${filename}";

describe("s3 adapter", () => {
  test("upload sends PutObjectCommand with bucket/key/contentType/metadata", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"abc"' });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const result = await files.upload("a.txt", "hello", {
      cacheControl: "public, max-age=60",
      contentType: "text/plain",
      metadata: { x: "y" },
    });

    expect(result.key).toBe("a.txt");
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toBe("abc");

    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    const [{ input }] = firstCall(calls).args;
    expect(input.Bucket).toBe("test-bucket");
    expect(input.Key).toBe("a.txt");
    expect(input.ContentType).toBe("text/plain");
    expect(input.Metadata).toEqual({ x: "y" });
    expect(input.CacheControl).toBe("public, max-age=60");
  });

  test("upload forwards lib-storage progress to onProgress", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const events: { loaded: number; total?: number }[] = [];

    const result = await files.upload("big.bin", "hello", {
      onProgress: (p) => events.push(p),
    });

    expect(events).toEqual([
      { loaded: 5, total: 10 },
      { loaded: 10, total: 10 },
    ]);
    expect(result.etag).toBe("progress-etag");
    // The progress path goes through lib-storage's Upload, not PutObjectCommand.
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test("multipart: true routes through lib-storage Upload, not PutObject", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const result = await files.upload("big.bin", "hello", { multipart: true });

    expect(FakeUpload.instances).toBe(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(result.etag).toBe("progress-etag");
    // Size is known locally (string body), so no follow-up head is needed.
    expect(result.size).toBe(5);
  });

  test("multipart object forwards partSize and concurrency to Upload", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.upload("big.bin", "hello", {
      multipart: { concurrency: 8, partSize: 5 * 1024 * 1024 },
    });

    expect(FakeUpload.lastOptions?.partSize).toBe(5 * 1024 * 1024);
    expect(FakeUpload.lastOptions?.queueSize).toBe(8);
  });

  test("multipart defaults queueSize to 4 and omits partSize", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.upload("big.bin", "hello", { multipart: true });

    expect(FakeUpload.lastOptions?.queueSize).toBe(4);
    expect(FakeUpload.lastOptions?.partSize).toBeUndefined();
  });

  test("unknown-length stream auto-engages Upload without the multipart flag", async () => {
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 11,
      ETag: '"progress-etag"',
      LastModified: new Date(1000),
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hello world"));
        controller.close();
      },
    });

    const result = await files.upload("stream.bin", stream);

    expect(FakeUpload.instances).toBe(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    // CompleteMultipartUpload carries no size, so the unsized stream falls back
    // to a follow-up head() for the authoritative size and lastModified.
    expect(result.size).toBe(11);
    expect(result.lastModified).toBe(1000);
  });

  test("plain sized upload still uses PutObject (Upload not loaded)", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"plain"' });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.upload("a.txt", "hello");

    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
    expect(FakeUpload.instances).toBe(0);
  });

  test("download returns a StoredFile with body bytes", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("hello") as unknown as undefined,
      ContentLength: 5,
      ContentType: "text/plain",
      ETag: '"e"',
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const got = await files.download("a.txt");
    expect(got.key).toBe("a.txt");
    expect(await got.text()).toBe("hello");
    expect(got.type).toBe("text/plain");
    expect(got.etag).toBe("e");
  });

  test("download forwards a byte range as the S3 Range param", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      // S3 replies 206 with the slice as the body and ContentLength set to it.
      Body: streamBody("234") as unknown as undefined,
      ContentLength: 3,
      ContentType: "text/plain",
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const got = await files.download("a.txt", { range: { end: 4, start: 2 } });
    expect(await got.text()).toBe("234");
    expect(got.size).toBe(3);
    const calls = s3Mock.commandCalls(GetObjectCommand);
    const [{ input }] = firstCall(calls).args;
    expect(input.Range).toBe("bytes=2-4");
  });

  test("download with an open-ended range sends bytes=start-", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("789") as unknown as undefined,
      ContentLength: 3,
      ContentType: "text/plain",
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    await adapter.download("a.txt", { range: { start: 7 } });
    const calls = s3Mock.commandCalls(GetObjectCommand);
    const [{ input }] = firstCall(calls).args;
    expect(input.Range).toBe("bytes=7-");
  });

  test("head returns metadata without fetching body", async () => {
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 7,
      ContentType: "application/json",
      ETag: '"h"',
      Metadata: { foo: "bar" },
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const info = await files.head("a.json");
    expect(info.size).toBe(7);
    expect(info.contentType).toBe("application/json");
    expect(info.etag).toBe("h");
    expect(info.metadata).toEqual({ foo: "bar" });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    s3Mock.on(HeadObjectCommand).resolves({});
    await expect(files.exists("a.txt")).resolves.toBe(true);

    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("missing"), {
        $metadata: { httpStatusCode: 404 },
        name: "NotFound",
      })
    );
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("head of a missing key reads like a download of it, not the SDK's UnknownError", async () => {
    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    // What the SDK throws for a HEAD 404: there is no XML body, so it names
    // the error NotFound and sets the placeholder message "UnknownError".
    s3Mock.on(HeadObjectCommand).rejects(
      new NotFound({
        $metadata: { httpStatusCode: 404 },
        message: "UnknownError",
      })
    );
    s3Mock.on(GetObjectCommand).rejects(
      new NoSuchKey({
        $metadata: { httpStatusCode: 404 },
        message: "The specified key does not exist.",
      })
    );
    const headError = await files.head("missing.txt").catch((error) => error);

    const downloadError = await files
      .download("missing.txt")
      .catch((error) => error);

    expect(headError).toBeInstanceOf(FilesError);
    expect(headError.code).toBe("NotFound");
    expect(headError.message).toBe("The specified key does not exist.");
    expect(headError.message).toBe(downloadError.message);
  });

  test("a bodyless non-404 failure drops the SDK's UnknownError placeholder", async () => {
    const adapter = s3({ bucket: "test-bucket", region: "us-east-1" });
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("UnknownError"), {
        $metadata: { httpStatusCode: 403 },
        name: "Unknown",
      })
    );
    const denied = await adapter.head("a.txt").catch((error) => error);
    expect(denied.code).toBe("Unauthorized");
    expect(denied.message).toBe("Unauthorized");

    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("UnknownError"), {
        $metadata: { httpStatusCode: 500 },
        name: "Unknown",
      })
    );
    const failed = await adapter.head("a.txt").catch((error) => error);
    expect(failed.code).toBe("Provider");
    expect(failed.message).toBe("S3 error");
  });

  test("delete sends DeleteObjectCommand", async () => {
    s3Mock.on(DeleteObjectCommand).resolves({});

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.delete("a.txt");
    const calls = s3Mock.commandCalls(DeleteObjectCommand);
    expect(calls).toHaveLength(1);
    const [{ input }] = firstCall(calls).args;
    expect(input.Bucket).toBe("test-bucket");
    expect(input.Key).toBe("a.txt");
  });

  test("deleteMany uses DeleteObjectsCommand when stopOnError is false", async () => {
    s3Mock.on(DeleteObjectsCommand).resolves({
      Deleted: [{ Key: "a.txt" }, { Key: "c.txt" }],
      Errors: [{ Code: "AccessDenied", Key: "b.txt", Message: "denied" }],
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const result = await files.delete(["a.txt", "b.txt", "c.txt"]);

    expect(result.results).toEqual(["a.txt", "c.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual(["b.txt"]);
    expect(result.errors?.[0]?.error.code).toBe("Unauthorized");
    const calls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(calls).toHaveLength(1);
    const [{ input }] = firstCall(calls).args;
    expect(input.Delete?.Objects).toEqual([
      { Key: "a.txt" },
      { Key: "b.txt" },
      { Key: "c.txt" },
    ]);
  });

  test("a bulk delete with stopOnError runs per key through delete() and stops at the first error", async () => {
    s3Mock
      .on(DeleteObjectCommand)
      .resolvesOnce({})
      .rejectsOnce(
        Object.assign(new Error("denied"), {
          $metadata: { httpStatusCode: 403 },
          name: "AccessDenied",
        })
      );

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const result = await files.delete(["a.txt", "b.txt", "c.txt"], {
      stopOnError: true,
    });

    expect(result.results).toEqual(["a.txt"]);
    expect(result.errors?.map((item) => item.key)).toEqual(["b.txt"]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  test("deleteMany stops on the first error when stopOnError is true", async () => {
    s3Mock
      .on(DeleteObjectCommand)
      .resolvesOnce({})
      .rejectsOnce(
        Object.assign(new Error("denied"), {
          $metadata: { httpStatusCode: 403 },
          name: "AccessDenied",
        })
      );
    const adapter = s3({ bucket: "test-bucket", region: "us-east-1" });

    const result = await adapter.deleteMany?.(["a.txt", "b.txt", "c.txt"], {
      stopOnError: true,
    });

    expect(result?.results).toEqual(["a.txt"]);
    expect(result?.errors?.map((item) => item.key)).toEqual(["b.txt"]);
    expect(result?.errors?.[0]?.error.code).toBe("Unauthorized");
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(2);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  test("deleteMany chunks DeleteObjectsCommand into batches of 1000", async () => {
    const keys = Array.from({ length: 1500 }, (_, i) => `k-${i}.txt`);
    s3Mock
      .on(DeleteObjectsCommand)
      .resolvesOnce({ Deleted: keys.slice(0, 1000).map((Key) => ({ Key })) })
      .resolvesOnce({ Deleted: keys.slice(1000).map((Key) => ({ Key })) });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const result = await files.delete(keys);

    expect(result.results).toEqual(keys);
    expect(result.errors).toBeUndefined();
    const calls = s3Mock.commandCalls(DeleteObjectsCommand);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.args[0].input.Delete?.Objects).toHaveLength(1000);
    expect(calls[1]?.args[0].input.Delete?.Objects).toHaveLength(500);
  });

  test("deleteMany sends DeleteObjectsCommand under the slice's signal", async () => {
    s3Mock.on(DeleteObjectsCommand).resolves({ Deleted: [{ Key: "a.txt" }] });
    const controller = new AbortController();
    const adapter = s3({ bucket: "test-bucket", region: "us-east-1" });

    await adapter.deleteMany?.(["a.txt"], { signal: controller.signal });
    await adapter.deleteMany?.(["a.txt"]);

    const calls = s3Mock.commandCalls(DeleteObjectsCommand);

    const sendOptions = calls.map(
      (call) =>
        (call.args as [DeleteObjectsCommand, { abortSignal?: AbortSignal }?])[1]
    );

    expect(sendOptions).toEqual([
      { abortSignal: controller.signal },
      undefined,
    ]);
  });

  test("copy sends CopyObjectCommand with encoded source", async () => {
    s3Mock.on(CopyObjectCommand).resolves({});

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.copy("foo bar.txt", "to.txt");
    const calls = s3Mock.commandCalls(CopyObjectCommand);
    expect(calls).toHaveLength(1);
    const [{ input }] = firstCall(calls).args;
    expect(input.CopySource).toBe("test-bucket/foo%20bar.txt");
  });

  test("native conditional primitives are exposed only for AWS S3 endpoints", () => {
    const native = s3({ bucket: "b", region: "us-east-1" });
    const conditional = requireNativeConditional(native);
    expect(conditional.copy).toMatchObject({
      atomicSourceDestination: true,
      destinationCreate: true,
      destinationReplace: true,
      sourceEtag: true,
    });

    const compatible = s3({
      bucket: "b",
      endpoint: "https://storage.example.test",
      region: "us-east-1",
    });

    expect(compatible.conditional).toBeUndefined();
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("an AWS_ENDPOINT_URL* redirect hides the primitives; `conditional` overrides either way", () => {
    const saved = {
      base: process.env.AWS_ENDPOINT_URL,
      s3: process.env.AWS_ENDPOINT_URL_S3,
    };

    delete process.env.AWS_ENDPOINT_URL;
    delete process.env.AWS_ENDPOINT_URL_S3;

    try {
      // S3Client honors these on its own, so an env-redirected client is an
      // S3-compatible service as far as conditional-header support goes.
      process.env.AWS_ENDPOINT_URL_S3 = "http://localhost:9000";
      expect(
        s3({ bucket: "b", region: "us-east-1" }).conditional
      ).toBeUndefined();
      delete process.env.AWS_ENDPOINT_URL_S3;
      process.env.AWS_ENDPOINT_URL = "http://localhost:4566";
      expect(
        s3({ bucket: "b", region: "us-east-1" }).conditional
      ).toBeUndefined();
      // An explicit opt-in wins over both the env redirect and a custom
      // endpoint (VPC / FIPS / GovCloud hostnames are still AWS).
      expect(
        s3({ bucket: "b", conditional: true, region: "us-east-1" }).conditional
      ).toBeDefined();
      delete process.env.AWS_ENDPOINT_URL;
      expect(
        s3({
          bucket: "b",
          conditional: true,
          endpoint: "https://bucket.vpce-abc.s3.us-east-1.vpce.amazonaws.com",
          region: "us-east-1",
        }).conditional
      ).toBeDefined();

      // And an explicit opt-out disables them on a canonical bucket.
      const optedOut = new Files({
        adapter: s3({ bucket: "b", conditional: false, region: "us-east-1" }),
      });

      expect(optedOut.capabilities.conditional.create).toBe(false);
    } finally {
      if (saved.base === undefined) {
        delete process.env.AWS_ENDPOINT_URL;
      } else {
        process.env.AWS_ENDPOINT_URL = saved.base;
      }

      if (saved.s3 === undefined) {
        delete process.env.AWS_ENDPOINT_URL_S3;
      } else {
        process.env.AWS_ENDPOINT_URL_S3 = saved.s3;
      }
    }

    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("custom endpoints fail every Files conditional operation before provider I/O", async () => {
    const files = new Files({
      adapter: s3({
        bucket: "b",
        endpoint: "https://storage.example.test",
        region: "us-east-1",
      }),
    });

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
    await expect(
      files.upload("created.txt", "body", {
        condition: { type: "create" },
      })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      files.upload("replaced.txt", "body", {
        condition: { etag: "old-etag", type: "replace" },
      })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      files.download("record.txt", { condition: { etag: "exact-etag" } })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      files.delete("record.txt", { condition: { etag: "delete-etag" } })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      files.copy("from.txt", "to.txt", {
        condition: {
          destination: { type: "create" },
          source: { etag: "source-etag" },
        },
      })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("Files preserves prefixes and retries AWS conditional request conflicts natively", async () => {
    s3Mock
      .on(PutObjectCommand)
      .rejectsOnce(
        Object.assign(new Error("retry the request"), {
          $metadata: { httpStatusCode: 409 },
          name: "ConditionalRequestConflict",
        })
      )
      .resolvesOnce({ ETag: '"created-etag"' });

    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
      prefix: "tenant/workspace",
    });

    expect(files.capabilities.conditional).toMatchObject({
      copy: {
        atomicSourceDestination: true,
        destinationCreate: true,
        destinationReplace: true,
        sourceEtag: true,
      },
      create: true,
      delete: true,
      exactRead: true,
      replace: true,
    });

    const result = await files.upload("record.txt", "body", {
      condition: { type: "create" },
      retries: { backoff: () => 0, max: 1 },
    });

    expect(result.etag).toBe("created-etag");
    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(2);

    for (const call of calls) {
      const [{ input }] = call.args;
      expect(input.Key).toBe("tenant/workspace/record.txt");
      expect(input.IfNoneMatch).toBe("*");
    }

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional create uses one PutObject with If-None-Match and preserves upload options", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"created-etag"' });

    const conditional = requireNativeConditional(
      s3({ bucket: "test-bucket", region: "us-east-1" })
    );

    const { signal } = new AbortController();
    const progress: { loaded: number; total?: number }[] = [];

    const result = await conditional.create("created.txt", "hello", {
      cacheControl: "private, max-age=60",
      contentType: "text/plain",
      metadata: { owner: "alice" },
      onProgress: (event) => progress.push(event),
      signal,
    });

    expect(result).toEqual({
      contentType: "text/plain",
      etag: "created-etag",
      key: "created.txt",
      size: 5,
    });
    expect(progress).toEqual([
      { loaded: 0, total: 5 },
      { loaded: 5, total: 5 },
    ]);
    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);

    const [{ input }, sendOptions] = firstCall(calls).args as [
      PutObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    expect(input).toMatchObject({
      Bucket: "test-bucket",
      CacheControl: "private, max-age=60",
      ContentLength: 5,
      ContentType: "text/plain",
      IfNoneMatch: "*",
      Key: "created.txt",
      Metadata: { owner: "alice" },
    });
    expect(input.IfMatch).toBeUndefined();
    expect(sendOptions).toEqual({ abortSignal: signal });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional replace quotes one canonical ETag and returns the new bare ETag", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"new-etag"' });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const result = await conditional.replace(
      "record.bin",
      new Uint8Array([1, 2, 3]),
      "old\\etag"
    );

    expect(result.etag).toBe("new-etag");
    const calls = s3Mock.commandCalls(PutObjectCommand);
    expect(calls).toHaveLength(1);
    const [{ input }] = firstCall(calls).args;
    expect(input.IfMatch).toBe('"old\\etag"');
    expect(input.IfNoneMatch).toBeUndefined();
    expect(input.ContentLength).toBe(3);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional writes accept an unquoted response ETag from a compatible endpoint", async () => {
    s3Mock.on(PutObjectCommand).resolves({ ETag: "bare-etag" });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const result = await conditional.create("record.bin", "abc");

    expect(result.etag).toBe("bare-etag");
  });

  test("exact read combines If-Match, range, signal, and normalized response metadata", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("234") as unknown as undefined,
      ContentLength: 3,
      ContentType: "text/plain",
      ETag: '"exact-etag"',
      Metadata: { protected: "true" },
    });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const { signal } = new AbortController();

    const got = await conditional.exactRead("record.txt", "exact-etag", {
      range: { end: 4, start: 2 },
      signal,
    });

    expect(await got.text()).toBe("234");
    expect(got.etag).toBe("exact-etag");
    expect(got.metadata).toEqual({ protected: "true" });
    const calls = s3Mock.commandCalls(GetObjectCommand);
    expect(calls).toHaveLength(1);

    const [{ input }, sendOptions] = firstCall(calls).args as [
      GetObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    expect(input).toMatchObject({
      Bucket: "b",
      IfMatch: '"exact-etag"',
      Key: "record.txt",
      Range: "bytes=2-4",
    });
    expect(sendOptions).toEqual({ abortSignal: signal });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("exact read surfaces its validated predicate when S3 omits the response ETag", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("body") as unknown as undefined,
      ContentLength: 4,
    });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const got = await conditional.exactRead("record.txt", "known-etag");

    expect(got.etag).toBe("known-etag");
  });

  test("exact read preserves stream mode when S3 returns an empty body", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      ContentLength: 0,
      ETag: '"exact-etag"',
    });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const got = await conditional.exactRead("record.txt", "exact-etag", {
      as: "stream",
    });

    expect(await got.text()).toBe("");
    expect(got.size).toBe(0);
    expect(got.etag).toBe("exact-etag");
  });

  test("exact read fails closed when the response ETag disagrees with its predicate", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("body") as unknown as undefined,
      ContentLength: 4,
      ETag: '"different-etag"',
    });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    await expect(
      conditional.exactRead("record.txt", "expected-etag")
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional delete uses one DeleteObject with If-Match and signal", async () => {
    s3Mock.on(DeleteObjectCommand).resolves({});

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const { signal } = new AbortController();

    await conditional.delete("record.txt", "delete-etag", { signal });

    const calls = s3Mock.commandCalls(DeleteObjectCommand);
    expect(calls).toHaveLength(1);

    const [{ input }, sendOptions] = firstCall(calls).args as [
      DeleteObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    expect(input).toMatchObject({
      Bucket: "b",
      IfMatch: '"delete-etag"',
      Key: "record.txt",
    });
    expect(sendOptions).toEqual({ abortSignal: signal });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional copy enforces source and destination predicates in the same command", async () => {
    s3Mock.on(CopyObjectCommand).resolves({});

    const conditional = requireNativeConditional(
      s3({ bucket: "test-bucket", region: "us-east-1" })
    );

    const { signal } = new AbortController();

    await conditional.copy.run(
      "source folder/a.txt",
      "created.txt",
      {
        destination: { type: "create" },
        source: { etag: "source-etag" },
      },
      { signal }
    );
    await conditional.copy.run("source.txt", "replaced.txt", {
      destination: { etag: "destination-etag", type: "replace" },
      source: { etag: "source-etag-2" },
    });

    const calls = s3Mock.commandCalls(CopyObjectCommand);
    expect(calls).toHaveLength(2);

    const [createCommand, createSendOptions] = firstCall(calls).args as [
      CopyObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    const { input: createInput } = createCommand;
    expect(createInput).toMatchObject({
      Bucket: "test-bucket",
      CopySource: "test-bucket/source%20folder%2Fa.txt",
      CopySourceIfMatch: '"source-etag"',
      IfNoneMatch: "*",
      Key: "created.txt",
    });
    expect(createInput?.IfMatch).toBeUndefined();
    expect(createSendOptions).toEqual({ abortSignal: signal });

    const [replaceCommand] = firstCall(calls.slice(1)).args as [
      CopyObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    const { input: replaceInput } = replaceCommand;
    expect(replaceInput).toMatchObject({
      CopySourceIfMatch: '"source-etag-2"',
      IfMatch: '"destination-etag"',
      Key: "replaced.txt",
    });
    expect(replaceInput?.IfNoneMatch).toBeUndefined();
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test("conditional copy maps a provider failure without issuing fallback I/O", async () => {
    s3Mock
      .on(CopyObjectCommand)
      .rejects(Object.assign(new Error("denied"), { name: "AccessDenied" }));

    const conditional = requireNativeConditional(
      s3({ bucket: "test-bucket", region: "us-east-1" })
    );

    await expect(
      conditional.copy.run("source.txt", "destination.txt", {
        destination: { type: "create" },
        source: { etag: "source-etag" },
      })
    ).rejects.toMatchObject({ code: "Unauthorized" });

    expect(s3Mock.commandCalls(CopyObjectCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  });

  test("conditional uploads reject multipart, resumable control, and unsized streams before provider I/O", async () => {
    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    const multipart = {
      multipart: true,
    } as unknown as AdapterUploadOptions;

    const controlled = {
      control: new UploadControl(),
    } as unknown as AdapterUploadOptions;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1]));
        controller.close();
      },
    });

    await expect(
      conditional.create("multipart.bin", "body", multipart)
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    await expect(
      conditional.create("controlled.bin", "body", controlled)
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    await expect(
      conditional.create("stream.bin", stream)
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    expect(s3Mock.calls()).toHaveLength(0);
    expect(FakeUpload.instances).toBe(0);
  });

  test("conditional operations reject non-canonical ETags before provider I/O", async () => {
    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    await expect(
      conditional.replace("record.txt", "body", '"already-quoted"')
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    await expect(
      conditional.exactRead("record.txt", "W/weak-etag")
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    await expect(
      conditional.delete("record.txt", "first,second")
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    await expect(
      conditional.copy.run("from", "to", {
        destination: { type: "create" },
        source: { etag: "*" },
      })
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("conditional create and replace fail permanently when S3 omits the committed ETag", async () => {
    s3Mock.on(PutObjectCommand).resolves({});

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    await expect(
      conditional.create("created.txt", "body")
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    await expect(
      conditional.replace("replaced.txt", "body", "old-etag")
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("conditional output ETags are validated and progress observers cannot retry a committed write", async () => {
    s3Mock
      .on(PutObjectCommand)
      .resolvesOnce({ ETag: '"bad,etag"' })
      .resolvesOnce({ ETag: '"good-etag"' });

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    await expect(
      conditional.create("invalid.txt", "body")
    ).rejects.toMatchObject({ code: "Provider", permanent: true });
    await expect(
      conditional.create("observed.txt", "body", {
        onProgress() {
          throw new Error("observer failed");
        },
      })
    ).resolves.toMatchObject({ etag: "good-etag" });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(2);
  });

  test("operation signals are forwarded to the AWS client", async () => {
    const { signal } = new AbortController();
    s3Mock.on(HeadObjectCommand).resolves({});

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    await files.head("a.txt", { signal });

    const call = firstCall(s3Mock.commandCalls(HeadObjectCommand));

    const [, options] = call.args as [
      HeadObjectCommand,
      { abortSignal?: AbortSignal }?,
    ];

    expect(options).toEqual({ abortSignal: signal });
  });

  test("list maps Contents into StoredFile items", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [
        { ETag: '"1"', Key: "a/1.txt", LastModified: new Date(), Size: 1 },
        { ETag: '"2"', Key: "a/2.txt", LastModified: new Date(), Size: 2 },
      ],
      IsTruncated: true,
      NextContinuationToken: "next",
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const out = await files.list({ limit: 10, prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt", "a/2.txt"]);
    expect(out.cursor).toBe("next");
    const calls = s3Mock.commandCalls(ListObjectsV2Command);
    const [{ input }] = firstCall(calls).args;
    expect(input.Prefix).toBe("a/");
    expect(input.MaxKeys).toBe(10);
  });

  test("list infers the content type from the key", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [
        { ETag: '"1"', Key: "a/report.csv", LastModified: new Date(), Size: 1 },
        { ETag: '"2"', Key: "a/photo.png", LastModified: new Date(), Size: 2 },
        { ETag: '"3"', Key: "a/blob", LastModified: new Date(), Size: 3 },
      ],
      IsTruncated: false,
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const out = await files.list({ prefix: "a/" });
    expect(out.items.map((i) => i.contentType)).toEqual([
      "text/csv; charset=utf-8",
      "image/png",
      // No extension to go on, so the generic fallback still applies
      "application/octet-stream",
    ]);
  });

  test("list passes Delimiter and maps CommonPrefixes to prefixes", async () => {
    s3Mock.on(ListObjectsV2Command).resolves({
      CommonPrefixes: [{ Prefix: "a/b/" }, { Prefix: "a/c/" }, {}],
      Contents: [
        { ETag: '"1"', Key: "a/1.txt", LastModified: new Date(), Size: 1 },
      ],
      IsTruncated: false,
    });

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    const out = await files.list({ delimiter: "/", prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(out.prefixes).toEqual(["a/b/", "a/c/"]);
    const calls = s3Mock.commandCalls(ListObjectsV2Command);
    const [{ input }] = firstCall(calls).args;
    expect(input.Delimiter).toBe("/");
  });

  test("url() returns a presigned GET URL by default (no publicBaseUrl)", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const url = await adapter.url("a.txt");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("a.txt");
    // Default expiry should land on 3600 (1 hour).
    expect(url).toContain("X-Amz-Expires=3600");
  });

  test("url() honors a per-call expiresIn override", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const url = await adapter.url("a.txt", { expiresIn: 120 });
    expect(url).toContain("X-Amz-Expires=120");
  });

  test("url() honors the adapter-level defaultUrlExpiresIn", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      defaultUrlExpiresIn: 300,
      region: "us-east-1",
    });

    const url = await adapter.url("a.txt");
    expect(url).toContain("X-Amz-Expires=300");
  });

  test("url() returns the publicBaseUrl when configured (no signing)", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com",
      region: "us-east-1",
    });

    const url = await adapter.url("a.txt");
    expect(url).toBe("https://cdn.example.com/a.txt");
    // No signature querystring when we route around signing.
    expect(url).not.toContain("X-Amz-Signature=");
  });

  test("url() trims a trailing slash on publicBaseUrl", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com/",
      region: "us-east-1",
    });

    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
  });

  test("url() URL-encodes special characters in the key but preserves / as path separator", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com",
      region: "us-east-1",
    });

    const url = await adapter.url("foo bar?baz#qux/a&b");
    expect(url).toBe("https://cdn.example.com/foo%20bar%3Fbaz%23qux/a%26b");
  });

  test("NoSuchKey is mapped to NotFound", async () => {
    s3Mock.on(GetObjectCommand).rejects(
      Object.assign(new Error("nope"), {
        $metadata: { httpStatusCode: 404 },
        name: "NoSuchKey",
      })
    );

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    try {
      await files.download("missing");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("AccessDenied is mapped to Unauthorized", async () => {
    s3Mock.on(GetObjectCommand).rejects(
      Object.assign(new Error("denied"), {
        $metadata: { httpStatusCode: 403 },
        name: "AccessDenied",
      })
    );

    const files = new Files({
      adapter: s3({ bucket: "test-bucket", region: "us-east-1" }),
    });

    try {
      await files.download("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("upload normalizes Uint8Array bodies and forwards content length", async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const result = await adapter.upload("k", new Uint8Array([1, 2, 3]));
    expect(result.size).toBe(3);
    const calls = s3Mock.commandCalls(PutObjectCommand);
    const [{ input }] = firstCall(calls).args;
    expect(input.Body).toBeInstanceOf(Uint8Array);
    expect(input.ContentType).toBe("application/octet-stream");
    expect(input.ContentLength).toBe(3);
  });

  test("upload normalizes ArrayBuffer bodies", async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const ab = new Uint8Array([1, 2, 3, 4]).buffer;
    const result = await adapter.upload("k", ab);
    expect(result.size).toBe(4);
    const [{ input }] = firstCall(s3Mock.commandCalls(PutObjectCommand)).args;
    expect(input.ContentLength).toBe(4);
  });

  test("upload normalizes ArrayBufferView (DataView) bodies", async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const view = new DataView(new Uint8Array([1, 2, 3, 4, 5]).buffer);
    const result = await adapter.upload("k", view);
    expect(result.size).toBe(5);
  });

  test("upload normalizes Blob bodies and uses Blob.type as default", async () => {
    s3Mock.on(PutObjectCommand).resolves({});
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const blob = new Blob([new Uint8Array([1, 2])], { type: "image/png" });
    const result = await adapter.upload("k", blob);
    expect(result.contentType).toBe("image/png");
    expect(result.size).toBe(2);
  });

  test("upload accepts ReadableStream bodies (auto-engages Upload)", async () => {
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 2,
      ETag: '"progress-etag"',
      LastModified: new Date(1_700_000_000_000),
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2]));
        c.close();
      },
    });

    const result = await adapter.upload("k", stream);
    // Unknown-length streams can't be sent in a single PutObject, so they
    // auto-route to lib-storage's Upload, which streams the body part-by-part.
    expect(FakeUpload.instances).toBe(1);
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(FakeUpload.lastOptions?.params?.Body).toBeInstanceOf(ReadableStream);
    expect(result.size).toBe(2);
    expect(result.lastModified).toBe(1_700_000_000_000);
  });

  test("upload of a stream body ignores a head() that finds another writer's object", async () => {
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 38,
      ETag: '"theirs"',
      LastModified: new Date(1_700_000_000_000),
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // FakeUpload's final progress event counts 10 bytes.
        c.enqueue(new Uint8Array(10));
        c.close();
      },
    });

    const result = await adapter.upload("k", stream);
    expect(result).toMatchObject({ etag: "progress-etag", size: 10 });
    expect(result.lastModified).toBeUndefined();
  });

  test("upload of a stream body reports the bytes sent if the head() probe fails", async () => {
    s3Mock.on(HeadObjectCommand).rejects(new Error("denied"));
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        // FakeUpload's final progress event counts 10 bytes.
        c.enqueue(new Uint8Array(10));
        c.close();
      },
    });

    const result = await adapter.upload("k", stream);
    expect(result.size).toBe(10);
    expect(result.lastModified).toBeUndefined();
  });

  test("download as stream returns a streaming StoredFile", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      Body: streamBody("streamed") as unknown as undefined,
      ContentLength: 8,
      ContentType: "text/plain",
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const got = await adapter.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- sequentially draining a stream reader
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        chunks.push(value);
      }
    }

    const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
    expect(total).toBe(8);
  });

  test("head() and list() items are plain FileInfo with no body", async () => {
    const lastModified = new Date(1_700_000_000_000);
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 5,
      ContentType: "text/plain",
      ETag: '"e"',
      LastModified: lastModified,
      Metadata: { foo: "bar" },
    });
    s3Mock.on(ListObjectsV2Command).resolves({
      Contents: [
        { ETag: '"1"', Key: "a.txt", LastModified: lastModified, Size: 5 },
      ],
      IsTruncated: false,
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    expect(await adapter.head("k")).toEqual({
      contentType: "text/plain",
      etag: "e",
      key: "k",
      lastModified: lastModified.getTime(),
      metadata: { foo: "bar" },
      size: 5,
    });
    const out = await adapter.list();
    expect(out.items).toEqual([
      {
        contentType: "text/plain; charset=utf-8",
        etag: "1",
        key: "a.txt",
        lastModified: lastModified.getTime(),
        size: 5,
      },
    ]);
    // Metadata calls never touch the body.
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });

  test("url forwards responseContentDisposition for forced-attachment downloads", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const url = await adapter.url("k.txt", {
      expiresIn: 60,
      responseContentDisposition: "attachment",
    });

    // S3 surfaces the override as `response-content-disposition` in the
    // querystring — without this the browser would render uploaded HTML
    // inline at the bucket's domain.
    expect(url).toContain("response-content-disposition=attachment");
    expect(url).toContain("X-Amz-Signature=");
  });

  test("url with responseContentDisposition forces signing even when publicBaseUrl is set", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com",
      region: "us-east-1",
    });

    // Without the override, publicBaseUrl wins.
    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");

    // With the override, signing wins because permanent CDN URLs can't
    // carry a Content-Disposition override — silently dropping it would
    // be a security regression.
    const signed = await adapter.url("a.txt", {
      responseContentDisposition: "attachment",
    });

    expect(signed).toContain("X-Amz-Signature=");
    expect(signed).toContain("response-content-disposition=attachment");
    expect(signed).not.toContain("cdn.example.com");
  });

  test("url binds responseContentType as response-content-type and forces signing over publicBaseUrl", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com",
      region: "us-east-1",
    });

    const signed = new URL(
      await adapter.url("a.pdf", { responseContentType: "application/pdf" })
    );

    expect(signed.searchParams.get("response-content-type")).toBe(
      "application/pdf"
    );
    expect(signed.searchParams.has("response-content-disposition")).toBe(false);
    expect(signed.searchParams.has("X-Amz-Signature")).toBe(true);
    expect(signed.host).not.toBe("cdn.example.com");
  });

  test("url with an explicit expiresIn forces signing even when publicBaseUrl is set", async () => {
    const files = new Files({
      adapter: s3({
        bucket: "b",
        credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
        publicBaseUrl: "https://cdn.example.com",
        region: "us-east-1",
      }),
    });

    // Without expiresIn, publicBaseUrl wins.
    expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    // With it, the caller asked for a link that expires — a permanent CDN
    // URL would silently ignore that, so signing wins.
    const signed = await files.url("a.txt", { expiresIn: 90 });
    expect(signed).toContain("X-Amz-Signature=");
    expect(signed).toContain("X-Amz-Expires=90");
    expect(signed).not.toContain("cdn.example.com");
  });

  test("signedUploadUrl returns method PUT with content-type header when no maxSize", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const out = await adapter.signedUploadUrl("k.txt", {
      contentType: "text/plain",
      expiresIn: 60,
    });

    expect(out.method).toBe("PUT");

    if (out.method === "PUT") {
      expect(out.url).toContain("X-Amz-Signature=");
      expect(out.headers).toEqual({ "Content-Type": "text/plain" });
    }
  });

  test("signedUploadUrl PUT signs content-type so a different type is rejected", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const typed = await adapter.signedUploadUrl("k.txt", {
      contentType: "image/png",
      expiresIn: 60,
    });

    // The presigner marks content-type unsignable by default, which would
    // leave the returned header advisory; it must be in the signed set.
    expect(
      new URL(typed.url).searchParams.get("X-Amz-SignedHeaders")?.split(";")
    ).toEqual(["content-type", "host"]);

    const untyped = await adapter.signedUploadUrl("k.txt", { expiresIn: 60 });
    expect(new URL(untyped.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "host"
    );
    expect(untyped.method === "PUT" && untyped.headers).toBeUndefined();
  });

  test("signedUploadUrl returns method POST with fields when maxSize is set", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const out = await adapter.signedUploadUrl("k.txt", {
      contentType: "image/png",
      expiresIn: 60,
      maxSize: 1024,
    });

    expect(out.method).toBe("POST");

    if (out.method === "POST") {
      expect(typeof out.url).toBe("string");
      expect(out.fields).toBeDefined();
      expect(out.fields["Content-Type"]).toBe("image/png");
    }
  });

  test.each([
    `shared/${POST_FILENAME}`,
    POST_FILENAME,
    `shared/${POST_FILENAME}.png`,
  ])("signedUploadUrl refuses a POST policy for the key %s", async (key) => {
    const adapter = s3({
      bucket: "test-bucket",
      credentials: { accessKeyId: "AKIA", secretAccessKey: "secret" },
      region: "us-east-1",
    });

    await expect(
      adapter.signedUploadUrl(key, { expiresIn: 60, maxSize: 1024 })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("uploader's file name"),
    });

    // A presigned PUT names one key, whatever characters are in it.
    const put = await adapter.signedUploadUrl(key, { expiresIn: 60 });
    expect(put.method).toBe("PUT");
    expect(decodeURIComponent(new URL(put.url).pathname)).toBe(`/${key}`);
  });

  test("signedUploadUrl POST policy defaults the content-length lower bound to 1 (rejects 0-byte uploads)", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const out = await adapter.signedUploadUrl("k.txt", {
      expiresIn: 60,
      maxSize: 1024,
    });

    expect(out.method).toBe("POST");

    if (out.method === "POST") {
      const policyJson = JSON.parse(
        Buffer.from(out.fields.Policy ?? "", "base64").toString("utf-8")
      );

      const range = (policyJson.conditions as unknown[]).find(
        (c): c is [string, number, number] =>
          Array.isArray(c) && c[0] === "content-length-range"
      );

      expect(range).toEqual(["content-length-range", 1, 1024]);
    }
  });

  test("signedUploadUrl POST policy honors explicit minSize: 0 when callers want empty uploads", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    const out = await adapter.signedUploadUrl("k.txt", {
      expiresIn: 60,
      maxSize: 1024,
      minSize: 0,
    });

    if (out.method === "POST") {
      const policyJson = JSON.parse(
        Buffer.from(out.fields.Policy ?? "", "base64").toString("utf-8")
      );

      const range = (policyJson.conditions as unknown[]).find(
        (c): c is [string, number, number] =>
          Array.isArray(c) && c[0] === "content-length-range"
      );

      expect(range).toEqual(["content-length-range", 0, 1024]);
    }
  });

  test("PreconditionFailed maps to Conflict", async () => {
    s3Mock.on(DeleteObjectCommand).rejects(
      Object.assign(new Error("conflict"), {
        $metadata: { httpStatusCode: 412 },
        name: "PreconditionFailed",
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    try {
      await adapter.delete("k");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Conflict");
    }
  });

  test("ConditionalRequestConflict maps to a retryable Provider error", () => {
    const providerError = Object.assign(new Error("retry the request"), {
      $metadata: { httpStatusCode: 409 },
      name: "ConditionalRequestConflict",
    });

    const error = mapS3Error(providerError);

    expect(error.code).toBe("Provider");
    expect(error.permanent).toBe(false);
    expect(error.cause).toBe(providerError);
  });

  test("upload error is mapped to Provider for unknown S3 errors", async () => {
    s3Mock.on(PutObjectCommand).rejects(
      Object.assign(new Error("server error"), {
        $metadata: { httpStatusCode: 500 },
        name: "InternalError",
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    try {
      await adapter.upload("k", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("server error");
    }
  });

  test("copy AccessDenied maps to Unauthorized", async () => {
    s3Mock.on(CopyObjectCommand).rejects(
      Object.assign(new Error("denied"), {
        $metadata: { httpStatusCode: 403 },
        name: "AccessDenied",
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    try {
      await adapter.copy("a", "b");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("head error: 404 maps to NotFound", async () => {
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("nope"), {
        $metadata: { httpStatusCode: 404 },
        name: "NotFound",
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    try {
      await adapter.head("missing");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("list error: 500 maps to Provider", async () => {
    s3Mock.on(ListObjectsV2Command).rejects(
      Object.assign(new Error("oops"), {
        $metadata: { httpStatusCode: 500 },
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    try {
      await adapter.list();
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("oops");
    }
  });

  test("mapS3Error falls back to default message when err has no message", () => {
    const err = mapS3Error({ $metadata: { httpStatusCode: 500 } });
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("S3 error");
  });

  test("mapS3Error returns the same FilesError instance when given one", () => {
    const original = new FilesError("Conflict", "boom");
    expect(mapS3Error(original)).toBe(original);
  });

  test("download as stream falls back to an empty stream when Body is undefined", async () => {
    s3Mock.on(GetObjectCommand).resolves({
      ContentLength: 0,
      ContentType: "text/plain",
    });
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const got = await adapter.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    const { done } = await reader.read();
    expect(done).toBe(true);
  });

  test("url: presigner errors are mapped via mapS3Error", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    failPresigner(adapter);
    await expect(adapter.url("k.txt")).rejects.toMatchObject({
      code: "Provider",
      message: "no credentials",
    });
  });

  test("signedUploadUrl PUT path: presigner errors are mapped via mapS3Error", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      region: "us-east-1",
    });

    failPresigner(adapter);
    await expect(
      adapter.signedUploadUrl("k.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({ code: "Provider", message: "no credentials" });
  });

  test("url and signedUploadUrl reject expiresIn past the SigV4 one-week cap with a clear message", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      defaultProviderMessage: "Wasabi error",
      region: "us-east-1",
    });

    const eightDays = 8 * 24 * 60 * 60;

    const urlError = await adapter
      .url("k.txt", { expiresIn: eightDays })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(urlError).toBeInstanceOf(FilesError);
    expect((urlError as FilesError).code).toBe("Invalid");
    expect((urlError as FilesError).permanent).toBe(true);
    expect((urlError as FilesError).message).toMatch(
      /^Wasabi error: presigned URLs must expire within 604800 seconds/u
    );
    await expect(
      adapter.signedUploadUrl("k.txt", { expiresIn: eightDays })
    ).rejects.toThrow(/604800 seconds/u);
    // Exactly one week is still allowed.
    expect(await adapter.url("k.txt", { expiresIn: 604_800 })).toContain(
      "X-Amz-Expires=604800"
    );

    // An explicit expiresIn signs even with a publicBaseUrl, so the cap
    // applies there too.
    const pub = s3({
      bucket: "b",
      credentials: { accessKeyId: "AKID", secretAccessKey: "SECRET" },
      publicBaseUrl: "https://cdn.example.com",
      region: "us-east-1",
    });

    await expect(
      pub.url("k.txt", { expiresIn: eightDays })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("an explicit endpoint defaults checksums to WHEN_REQUIRED; AWS keeps the SDK default", async () => {
    const saved = {
      req: process.env.AWS_REQUEST_CHECKSUM_CALCULATION,
      res: process.env.AWS_RESPONSE_CHECKSUM_VALIDATION,
    };

    delete process.env.AWS_REQUEST_CHECKSUM_CALCULATION;
    delete process.env.AWS_RESPONSE_CHECKSUM_VALIDATION;

    try {
      // S3-compatible services (B2 and others) reject the
      // x-amz-checksum-crc32 header newer SDKs send on every PutObject.
      const compatible = s3({
        bucket: "b",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
      }).raw.config;

      expect(await compatible.requestChecksumCalculation()).toBe(
        "WHEN_REQUIRED"
      );
      expect(await compatible.responseChecksumValidation()).toBe(
        "WHEN_REQUIRED"
      );
      const aws = s3({ bucket: "b", region: "us-east-1" }).raw.config;
      expect(await aws.requestChecksumCalculation()).toBe("WHEN_SUPPORTED");
      expect(await aws.responseChecksumValidation()).toBe("WHEN_SUPPORTED");
      // The standard env vars still override the endpoint default.
      process.env.AWS_REQUEST_CHECKSUM_CALCULATION = "WHEN_SUPPORTED";
      process.env.AWS_RESPONSE_CHECKSUM_VALIDATION = "WHEN_SUPPORTED";

      const overridden = s3({
        bucket: "b",
        endpoint: "https://s3.us-west-004.backblazeb2.com",
        region: "us-west-004",
      }).raw.config;

      expect(await overridden.requestChecksumCalculation()).toBe(
        "WHEN_SUPPORTED"
      );
      expect(await overridden.responseChecksumValidation()).toBe(
        "WHEN_SUPPORTED"
      );
    } finally {
      for (const [name, value] of [
        ["AWS_REQUEST_CHECKSUM_CALCULATION", saved.req],
        ["AWS_RESPONSE_CHECKSUM_VALIDATION", saved.res],
      ] as const) {
        if (value === undefined) {
          // oxlint-disable-next-line no-dynamic-delete
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  test("declares the full S3 capability set", () => {
    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
    });

    expect(files.capabilities).toMatchObject({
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

  test("publicUrl follows publicBaseUrl per instance", () => {
    const pub = new Files({
      adapter: s3({
        bucket: "b",
        publicBaseUrl: "https://cdn.example.com",
        region: "us-east-1",
      }),
    });

    expect(pub.capabilities.publicUrl).toBe(true);
    // A public instance can still sign, so expiring URLs stay available.
    expect(pub.capabilities.signedUrl.supported).toBe(true);
  });

  test("declares the SigV4 one-week ceiling as signedUrl.maxExpiresIn", () => {
    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
    });

    expect(files.capabilities.signedUrl).toEqual({
      contentType: true,
      disposition: true,
      expiry: "exact",
      maxExpiresIn: 604_800,
      supported: true,
    });
  });

  test("signedUpload binds contentType and enforces maxSize (POST policy) under the SigV4 ceiling", () => {
    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
    });

    expect(files.capabilities.signedUpload).toEqual({
      contentType: true,
      maxExpiresIn: 604_800,
      maxSize: true,
      supported: true,
    });
  });

  test("missing region throws at construction", () => {
    const oldRegion = process.env.AWS_REGION;
    const oldDefault = process.env.AWS_DEFAULT_REGION;
    delete process.env.AWS_REGION;
    delete process.env.AWS_DEFAULT_REGION;

    try {
      expect(() => s3({ bucket: "x" })).toThrow(/region/u);
      let thrown: unknown;

      try {
        s3({ bucket: "x" });
      } catch (error) {
        thrown = error;
      }

      expect(thrown).toMatchObject({ code: "Invalid", permanent: true });
    } finally {
      if (oldRegion) {
        process.env.AWS_REGION = oldRegion;
      }

      if (oldDefault) {
        process.env.AWS_DEFAULT_REGION = oldDefault;
      }
    }
  });

  test("deleteMany with an empty key list resolves to an empty result without any request", async () => {
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const result = await adapter.deleteMany?.([]);
    expect(result).toEqual({ results: [] });
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  test("deleteMany with stopOnError returns all keys when every delete succeeds", async () => {
    s3Mock.on(DeleteObjectCommand).resolves({});
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    const result = await adapter.deleteMany?.(["a.txt", "b.txt", "c.txt"], {
      stopOnError: true,
    });

    expect(result?.results).toEqual(["a.txt", "b.txt", "c.txt"]);
    expect(result?.errors).toBeUndefined();
    // stopOnError takes the per-key path, never the bulk DeleteObjects.
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(3);
    expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  });

  test("deleteMany maps a whole-batch DeleteObjects failure onto every key in the batch", async () => {
    s3Mock.on(DeleteObjectsCommand).rejects(
      Object.assign(new Error("denied"), {
        $metadata: { httpStatusCode: 403 },
        name: "AccessDenied",
      })
    );
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const result = await adapter.deleteMany?.(["a.txt", "b.txt"]);
    // S3 doesn't tell us which keys failed when the request itself fails, so
    // the mapped error is attached to every key in the batch.
    expect(result?.results).toEqual([]);
    expect(result?.errors?.map((item) => item.key)).toEqual(["a.txt", "b.txt"]);
    expect(
      result?.errors?.every((item) => item.error.code === "Unauthorized")
    ).toBe(true);
    // The same mapped instance is reused across the batch's keys.
    expect(result?.errors?.[0]?.error).toBe(result?.errors?.[1]?.error);
  });

  test("mapS3Error 2-arg form returns the same FilesError instance when given one", () => {
    const original = new FilesError("NotFound", "gone");

    const mapped = mapS3Error(original, {
      Conflict: "Conflict",
      NotFound: "Not found",
      Provider: "R2 error",
      Unauthorized: "Unauthorized",
    });

    expect(mapped).toBe(original);
  });

  test("mapS3Error 2-arg form re-derives the code and prefers the original error's message", () => {
    const mapped = mapS3Error(
      Object.assign(new Error("server said no"), {
        $metadata: { httpStatusCode: 403 },
        name: "AccessDenied",
      }),
      {
        Conflict: "Conflict",
        NotFound: "Not found",
        Provider: "R2 error",
        Unauthorized: "Unauthorized",
      }
    );

    // Code is re-derived from the SDK error (403/AccessDenied -> Unauthorized).
    expect(mapped.code).toBe("Unauthorized");
    // The original message wins over the per-code fallback table.
    expect(mapped.message).toBe("server said no");
  });

  test("mapS3Error 2-arg form falls back to the per-code message when the error has none", () => {
    const mapped = mapS3Error(
      { $metadata: { httpStatusCode: 500 } },
      {
        Conflict: "Conflict",
        NotFound: "Not found",
        Provider: "R2 error",
        Unauthorized: "Unauthorized",
      }
    );

    expect(mapped.code).toBe("Provider");
    expect(mapped.message).toBe("R2 error");
  });

  test("mapS3Error treats the SDK's bodyless UnknownError message as no message", () => {
    const headMiss = Object.assign(new Error("UnknownError"), {
      $metadata: { httpStatusCode: 404 },
      name: "NotFound",
    });

    expect(mapS3Error(headMiss).message).toBe(
      "The specified key does not exist."
    );
    // The 2-arg form's per-code table fills in instead of the placeholder.
    expect(
      mapS3Error(headMiss, {
        Conflict: "Conflict",
        NotFound: "Gone",
        Provider: "R2 error",
        Unauthorized: "Unauthorized",
      }).message
    ).toBe("Gone");
    // A 404 naming a different code (a missing bucket) keeps the generic text.
    expect(
      mapS3Error({ $metadata: { httpStatusCode: 404 }, name: "NoSuchBucket" })
        .message
    ).toBe("Not found");
  });

  test("aborting an in-flight lib-storage upload calls Upload.abort()", async () => {
    const controller = new AbortController();
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const events: { loaded: number }[] = [];
    // The abort listener is wired before Upload.done() runs, so aborting
    // from inside the first progress callback deterministically triggers it.
    await adapter.upload("big.bin", "hello", {
      multipart: true,
      onProgress: (p) => {
        events.push(p);
        controller.abort();
      },
      signal: controller.signal,
    });
    expect(events.length).toBeGreaterThan(0);
    expect(FakeUpload.aborted).toBe(1);
  });

  test("aborting a lib-storage upload ends the body it is waiting on", async () => {
    // lib-storage discards the parts it has sent only once its reads of the
    // body settle. Left waiting on a source that has stalled, it never did, and
    // the bucket kept (and billed for) the unfinished upload.
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<unknown>();
    const done = spyOn(FakeUpload.prototype, "done");
    let readError: unknown;
    done.mockImplementation(async () => {
      try {
        // SAFETY: the adapter was given a stream, so that is what it hands on.
        await new Response(
          FakeUpload.lastOptions?.params?.Body as BodyInit
        ).text();
      } catch (error) {
        readError = error;
      }

      throw new Error("Upload aborted.");
    });

    try {
      const pending = s3({ bucket: "b", region: "us-east-1" }).upload(
        "big.bin",
        new ReadableStream<Uint8Array>({
          cancel: cancelled.resolve,
          start(stream) {
            stream.enqueue(new TextEncoder().encode("partial"));
            setTimeout(() => controller.abort("stop"), 5);
          },
        }),
        { signal: controller.signal }
      );

      await expect(pending).rejects.toBeInstanceOf(FilesError);
    } finally {
      done.mockRestore();
    }

    expect(readError).toMatchObject({ aborted: true });
    expect(await cancelled.promise).toBe("stop");
    expect(FakeUpload.aborted).toBe(1);
  });

  test("requestHandler reaches the SDK client", () => {
    const requestHandler = {
      handle: () => Promise.reject(new Error("not reached")),
    };

    const { config } = s3({
      bucket: "b",
      region: "us-east-1",
      requestHandler,
    }).raw;

    // SAFETY: a handler of the caller's own is used as it is.
    expect(config.requestHandler as unknown).toBe(requestHandler);
  });

  test("a lib-storage upload's data requests carry the abort signal", async () => {
    // lib-storage sends its requests bare, so its abort() only stops it
    // starting new ones: a PutObject already in flight would still land the
    // object after the caller was told the upload was aborted.
    s3Mock.on(PutObjectCommand).resolves({});
    s3Mock.on(UploadPartCommand).resolves({});
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    const { signal } = new AbortController();
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    await adapter.upload("big.bin", "hello", { multipart: true, signal });
    const client = FakeUpload.lastOptions?.client;

    if (!client) {
      throw new Error("expected the Upload to be given a client");
    }

    const target = { Bucket: "b", Key: "big.bin" };
    await client.send(new PutObjectCommand({ ...target, Body: "hello" }));
    await client.send(
      new UploadPartCommand({ ...target, PartNumber: 1, UploadId: "u1" })
    );
    expect(
      sendOptionsOf(firstCall(s3Mock.commandCalls(PutObjectCommand)))
    ).toEqual({ abortSignal: signal });
    expect(
      sendOptionsOf(firstCall(s3Mock.commandCalls(UploadPartCommand)))
    ).toEqual({ abortSignal: signal });
    // Opening the multipart upload and aborting it stay off the signal: a
    // cancelled CreateMultipartUpload would hide the UploadId the cleanup
    // needs, and the cleanup itself runs after the abort.
    await client.send(new CreateMultipartUploadCommand(target));
    await client.send(
      new AbortMultipartUploadCommand({ ...target, UploadId: "u1" })
    );
    expect(
      sendOptionsOf(
        firstCall(s3Mock.commandCalls(CreateMultipartUploadCommand))
      )
    ).toBeUndefined();
    expect(
      sendOptionsOf(firstCall(s3Mock.commandCalls(AbortMultipartUploadCommand)))
    ).toBeUndefined();
    // The rest of the client is the adapter's own.
    expect(client.config).toBe(adapter.raw.config);
    // Without a signal there is nothing to carry, so it's the client itself.
    await adapter.upload("big.bin", "hello", { multipart: true });
    expect(FakeUpload.lastOptions?.client).toBe(adapter.raw);
  });

  test("a lib-storage upload detaches its abort listener once it settles", async () => {
    // A long-lived signal (e.g. a Files-level default) must not keep every
    // finished Upload, and the body it holds, reachable.
    const { signal } = new AbortController();
    const added: unknown[] = [];
    const removed: unknown[] = [];
    const add = signal.addEventListener.bind(signal);
    const remove = signal.removeEventListener.bind(signal);
    signal.addEventListener = ((type: string, listener: EventListener) => {
      added.push(listener);
      add(type, listener);
    }) as typeof signal.addEventListener;
    signal.removeEventListener = ((type: string, listener: EventListener) => {
      removed.push(listener);
      remove(type, listener);
    }) as typeof signal.removeEventListener;
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    await adapter.upload("big.bin", "hello", {
      onProgress: () => {
        // progress path engages lib-storage
      },
      signal,
    });
    expect(added).toHaveLength(1);
    expect(removed).toEqual(added);
    expect(FakeUpload.aborted).toBe(0);
  });

  test("a missing @aws-sdk/lib-storage fails permanently, so retries don't re-issue the upload", async () => {
    const missing = Object.assign(
      new Error("Cannot find package '@aws-sdk/lib-storage'"),
      { code: "ERR_MODULE_NOT_FOUND" }
    );

    await expect(
      loadLibStorage(() => Promise.reject(missing))
    ).rejects.toMatchObject({
      cause: missing,
      code: "Unsupported",
      message: expect.stringContaining("@aws-sdk/lib-storage"),
      permanent: true,
    });
  });

  test("a signal already aborted before Upload is built aborts instead of uploading", async () => {
    const controller = new AbortController();
    controller.abort();
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    // The signal can flip during the awaits that precede the Upload (body
    // normalization, the lazy lib-storage import); an "abort" listener never
    // fires for an already-aborted signal, so the upload used to proceed.
    await expect(
      adapter.upload("big.bin", "hello", {
        multipart: true,
        signal: controller.signal,
      })
    ).rejects.toMatchObject({ aborted: true });
    expect(FakeUpload.instances).toBe(1);
    expect(FakeUpload.aborted).toBe(1);
    expect(FakeUpload.completed).toBe(0);
  });
});

const rbAdapter = () => s3({ bucket: "rb", region: "us-east-1" });

describe("s3 resumable uploads", () => {
  const FIVE_MIB = 5 * 1024 * 1024;
  const adapter = rbAdapter;

  const mockSession = () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: FIVE_MIB + 10,
      ContentType: "application/octet-stream",
      ETag: '"final"',
      LastModified: new Date(0),
    });
  };

  test("fresh multipart upload creates, uploads parts, and completes", async () => {
    mockSession();
    const files = new Files({ adapter: adapter() });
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
    expect(result.etag).toBe("final");
    expect(result.lastModified).toBe(0);
    expect(control.status).toBe("completed");
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(1);
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(2);
    const [complete] = s3Mock.commandCalls(CompleteMultipartUploadCommand);

    const completeInput = complete?.args[0]?.input as {
      MultipartUpload?: { Parts?: unknown[] };
    };

    expect(completeInput.MultipartUpload?.Parts).toHaveLength(2);
    expect(control.session?.provider).toBe("s3");
  });

  const begin = async (total: number, partSize?: number) => {
    const driver = adapter().resumableUpload?.("big.bin", {
      ...(partSize !== undefined && { multipart: { partSize } }),
    });

    if (!driver) {
      throw new Error("expected a resumable driver");
    }

    const session = await driver.begin({
      contentType: "application/octet-stream",
      total,
    });

    if (session.provider !== "s3") {
      throw new Error("expected an s3 session");
    }

    // The token pins the same part size the runner slices by.
    expect(session.partSize).toBe(driver.partSize);

    return driver.partSize;
  };

  test("begin() grows partSize so the body fits in S3's 10,000-part limit", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    const GIB = 1024 * 1024 * 1024;

    // Small bodies keep the 5 MiB default and an explicit larger partSize.
    expect(await begin(FIVE_MIB * 3)).toBe(FIVE_MIB);
    expect(await begin(FIVE_MIB * 3, 2 * FIVE_MIB)).toBe(2 * FIVE_MIB);
    // 100 GiB at 5 MiB would need 20,480 parts; scale up to fit 10,000.
    const size = await begin(100 * GIB);
    expect(size).toBe(Math.ceil((100 * GIB) / 10_000));
    expect(Math.ceil((100 * GIB) / size)).toBeLessThanOrEqual(10_000);
    // Never past S3's 5 GiB per-part maximum.
    expect(await begin(100_000 * GIB)).toBe(5 * GIB);
  });

  test("resume skips already-uploaded parts via ListParts", async () => {
    s3Mock.on(ListPartsCommand).resolves({
      IsTruncated: false,
      Parts: [{ ETag: '"p1"', PartNumber: 1, Size: FIVE_MIB }],
    });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p2"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: FIVE_MIB + 10,
      ETag: '"final"',
    });
    const files = new Files({ adapter: adapter() });

    const token: ResumableUploadSession = {
      bucket: "rb",
      key: "big.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "u1",
    };

    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      { control: UploadControl.from(token), multipart: { partSize: FIVE_MIB } }
    );

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(1);
  });

  test("ListParts pagination is followed across pages", async () => {
    s3Mock
      .on(ListPartsCommand)
      .resolvesOnce({
        IsTruncated: true,
        NextPartNumberMarker: "1",
        Parts: [{ ETag: '"p1"', PartNumber: 1, Size: FIVE_MIB }],
      })
      .resolves({
        IsTruncated: false,
        Parts: [{ ETag: '"p2"', PartNumber: 2, Size: 10 }],
      });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: FIVE_MIB + 10,
      ETag: '"final"',
    });
    const files = new Files({ adapter: adapter() });

    const token: ResumableUploadSession = {
      bucket: "rb",
      key: "big.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "u1",
    };

    // Both parts already present → no new UploadPart calls.
    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      { control: UploadControl.from(token), multipart: { partSize: FIVE_MIB } }
    );

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(s3Mock.commandCalls(UploadPartCommand)).toHaveLength(0);
    expect(s3Mock.commandCalls(ListPartsCommand)).toHaveLength(2);
  });

  test("abort discards the multipart upload", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    const files = new Files({ adapter: adapter() });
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
    expect(control.status).toBe("aborted");
  });

  test("files.abortUpload aborts a persisted multipart upload from its token", async () => {
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
    const files = new Files({ adapter: adapter() });
    await files.abortUpload("big.bin", {
      bucket: "rb",
      key: "big.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "persisted",
    });
    const calls = s3Mock.commandCalls(AbortMultipartUploadCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0].input).toEqual({
      Bucket: "rb",
      Key: "big.bin",
      UploadId: "persisted",
    });
  });

  test("files.abortUpload treats an already-gone upload (NoSuchUpload) as done", async () => {
    s3Mock.on(AbortMultipartUploadCommand).rejects(
      Object.assign(new Error("The specified upload does not exist."), {
        $metadata: { httpStatusCode: 404 },
        name: "NoSuchUpload",
      })
    );
    const files = new Files({ adapter: adapter() });
    await expect(
      files.abortUpload("big.bin", {
        bucket: "rb",
        key: "big.bin",
        partSize: FIVE_MIB,
        provider: "s3",
        uploadId: "completed",
      })
    ).resolves.toBeUndefined();
  });

  test("files.abortUpload refuses a token for a different key", async () => {
    const files = new Files({ adapter: adapter() });
    await expect(
      files.abortUpload("big.bin", {
        bucket: "rb",
        key: "other.bin",
        partSize: FIVE_MIB,
        provider: "s3",
        uploadId: "u1",
      })
    ).rejects.toThrow(/does not match/u);
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
  });

  test("a missing UploadId from CreateMultipartUpload throws", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({});
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("big.bin", "data", { control: new UploadControl() })
    ).rejects.toThrow(/UploadId/u);
  });

  test("a CreateMultipartUpload failure is wrapped", async () => {
    s3Mock.on(CreateMultipartUploadCommand).rejects(new Error("boom"));
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("big.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("an UploadPart failure rejects when retries are exhausted", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).rejects(new Error("part boom"));
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("big.bin", "data", {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a CompleteMultipartUpload failure is wrapped", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock
      .on(CompleteMultipartUploadCommand)
      .rejects(new Error("complete boom"));
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("big.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("resuming a token from another provider throws", async () => {
    const files = new Files({ adapter: adapter() });

    const token = {
      bucket: "rb",
      key: "big.bin",
      provider: "gcs",
      uri: "x",
    } as ResumableUploadSession;

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/Cannot resume a gcs/u);
  });

  test("resuming a token for a different key throws", async () => {
    const files = new Files({ adapter: adapter() });

    const token: ResumableUploadSession = {
      bucket: "rb",
      key: "other.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "u1",
    };

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/does not match/u);
  });
});

const checksumParams = (url: string): string[] =>
  [...new URL(url).searchParams.keys()].filter((name) => {
    const lower = name.toLowerCase();

    return (
      lower.startsWith("x-amz-checksum-") ||
      lower === "x-amz-sdk-checksum-algorithm"
    );
  });

const assignEnv = (values: Record<string, string | undefined>): void => {
  for (const [name, value] of Object.entries(values)) {
    if (value === undefined) {
      Reflect.deleteProperty(process.env, name);
    } else {
      process.env[name] = value;
    }
  }
};

const withEnv = (
  vars: Record<string, string | undefined>,
  run: () => void
): void => {
  const saved = Object.fromEntries(
    Object.keys(vars).map((name) => [name, process.env[name]])
  );

  assignEnv(vars);

  try {
    run();
  } finally {
    assignEnv(saved);
  }
};

describe("s3 presigned uploads", () => {
  const creds = { accessKeyId: "AKID", secretAccessKey: "SECRET" };

  test("a presigned PUT on canonical AWS carries no precomputed checksum", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: creds,
      region: "us-east-1",
    });

    // The SDK default is WHEN_SUPPORTED on AWS, which would sign the empty
    // presign body's CRC32 (AAAAAA==) into the URL and fail every real PUT.
    for (const signOpts of [
      { expiresIn: 60 },
      { contentType: "image/png", expiresIn: 60 },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- two sequential cases
      const out = await adapter.signedUploadUrl("k.txt", signOpts);
      expect(out.method).toBe("PUT");
      expect(checksumParams(out.url)).toEqual([]);
    }

    // Only the one presign command is touched: the shared client keeps the
    // SDK's checksum behavior for ordinary uploads.
    expect(
      adapter.raw.middlewareStack
        .identify()
        .some((entry) => entry.includes("filesSdkPresignWithoutChecksum"))
    ).toBe(false);
  });

  test("a presigned PUT drops the checksum even when the env opts back into WHEN_SUPPORTED", async () => {
    const saved = process.env.AWS_REQUEST_CHECKSUM_CALCULATION;
    process.env.AWS_REQUEST_CHECKSUM_CALCULATION = "WHEN_SUPPORTED";

    try {
      const adapter = s3({
        bucket: "b",
        credentials: creds,
        endpoint: "https://storage.example.test",
        region: "us-east-1",
      });

      const out = await adapter.signedUploadUrl("k.txt", { expiresIn: 60 });
      expect(checksumParams(out.url)).toEqual([]);
    } finally {
      if (saved === undefined) {
        delete process.env.AWS_REQUEST_CHECKSUM_CALCULATION;
      } else {
        process.env.AWS_REQUEST_CHECKSUM_CALCULATION = saved;
      }
    }
  });

  test("a positive minSize without maxSize fails closed; minSize 0 still presigns a PUT", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: creds,
      defaultProviderMessage: "Wasabi error",
      region: "us-east-1",
    });

    const rejection = await adapter
      .signedUploadUrl("k.txt", { expiresIn: 60, minSize: 10 })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(FilesError);
    expect((rejection as FilesError).code).toBe("Unsupported");
    expect((rejection as FilesError).message).toMatch(
      /^Wasabi error: `minSize` is enforced only by the presigned POST policy/u
    );

    const put = await adapter.signedUploadUrl("k.txt", {
      expiresIn: 60,
      minSize: 0,
    });

    expect(put.method).toBe("PUT");

    // With maxSize the floor rides on the POST policy as before.
    const post = await adapter.signedUploadUrl("k.txt", {
      expiresIn: 60,
      maxSize: 100,
      minSize: 10,
    });

    expect(post.method).toBe("POST");
  });

  test("a presigned POST rejects expiresIn past the SigV4 one-week cap", async () => {
    const adapter = s3({
      bucket: "b",
      credentials: creds,
      region: "us-east-1",
    });

    const rejection = await adapter
      .signedUploadUrl("k.txt", { expiresIn: 30 * 86_400, maxSize: 100 })
      .then(() => null)
      .catch((error: unknown) => error);

    expect(rejection).toBeInstanceOf(FilesError);
    expect((rejection as FilesError).code).toBe("Invalid");
    expect((rejection as FilesError).message).toMatch(/604800 seconds/u);

    // Exactly one week still signs.
    const post = await adapter.signedUploadUrl("k.txt", {
      expiresIn: 604_800,
      maxSize: 100,
    });

    expect(post.method).toBe("POST");
  });
});

describe("s3 endpoint classification", () => {
  test("an explicit amazonaws.com endpoint is AWS: S3 events and the conditional primitives", () => {
    withEnv(
      { AWS_ENDPOINT_URL: undefined, AWS_ENDPOINT_URL_S3: undefined },
      () => {
        for (const endpoint of [
          "https://s3.us-east-1.amazonaws.com",
          "https://bucket.vpce-abc.s3.us-east-1.vpce.amazonaws.com",
          "https://s3.cn-north-1.amazonaws.com.cn",
        ]) {
          const files = new Files({
            adapter: s3({ bucket: "b", endpoint, region: "us-east-1" }),
          });

          expect(files.capabilities.events).toEqual({ format: "s3" });
          expect(files.capabilities.conditional.create).toBe(true);
        }
      }
    );
  });

  test("an AWS_ENDPOINT_URL* redirect to AWS stays AWS; anything else is S3-compatible", () => {
    withEnv(
      {
        AWS_ENDPOINT_URL: undefined,
        AWS_ENDPOINT_URL_S3: "https://s3.eu-west-1.amazonaws.com",
      },
      () => {
        const adapter = s3({ bucket: "b", region: "eu-west-1" });
        expect(adapter.capabilities?.events).toEqual({ format: "s3" });
        expect(adapter.conditional).toBeDefined();
      }
    );
    withEnv(
      { AWS_ENDPOINT_URL: undefined, AWS_ENDPOINT_URL_S3: undefined },
      () => {
        for (const endpoint of [
          "https://storage.example.test",
          // A lookalike suffix is not AWS.
          "https://s3.notamazonaws.com",
          // Unparseable: fail closed.
          "s3.amazonaws.com",
        ]) {
          const adapter = s3({ bucket: "b", endpoint, region: "us-east-1" });
          expect(adapter.capabilities?.events).toBe(false);
          expect(adapter.conditional).toBeUndefined();
        }
      }
    );
  });
});

describe("s3 local refusals are Invalid, not retried Provider errors", () => {
  test("non-ASCII metadata is refused before any request", async () => {
    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
      retries: 2,
    });

    // Latin-1 included: Node sends "é" as one byte while the SigV4 signer
    // hashes it as two (UTF-8), so S3 answers SignatureDoesNotMatch.
    for (const title of ["日本", "café"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per value, in order
      const rejection = await files
        .upload("k.txt", "hi", { metadata: { title } })
        .then(() => null)
        .catch((error: unknown) => error);

      expect(rejection).toBeInstanceOf(FilesError);
      expect((rejection as FilesError).code).toBe("Invalid");
      expect((rejection as FilesError).message).toMatch(
        /metadata key "title" can't be sent as an HTTP header.*printable ASCII.*encodeURIComponent/u
      );
    }

    expect(s3Mock.calls()).toHaveLength(0);
    // Printable ASCII (and an encoded value) still goes out.
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"e"' });
    await files.upload("k.txt", "hi", {
      metadata: { note: "a\tb ~", title: encodeURIComponent("café") },
    });
    expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(1);
  });

  test("a contentType or cacheControl that can't be a header is Invalid on every write path", async () => {
    // Straight to the adapter: the refusal is its own, before any request,
    // whatever `Files` checks first.
    const adapter = s3({ bucket: "b", region: "us-east-1" });

    for (const options of [
      { contentType: "text/plain\r\nx-evil: 1" },
      { contentType: "text/é" },
      { cacheControl: "max-age=1 ✓" },
      { cacheControl: "max-age=1\n" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per option, in order
      const error = await adapter
        .upload("k.txt", "hi", options)
        .then(() => null)
        .catch((error_: unknown) => error_);

      expect(error).toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(
          /`(?:contentType|cacheControl)` can't be sent as an HTTP header/u
        ),
      });
    }

    const conditional = requireNativeConditional(adapter);
    await expect(
      conditional.create("k.txt", "hi", { contentType: "text/é" })
    ).rejects.toMatchObject({ code: "Invalid" });

    const driver = adapter.resumableUpload?.("big.bin", {
      cacheControl: "max-age=1\r\n",
    });

    await expect(
      driver?.begin({ contentType: "application/octet-stream", total: 10 })
    ).rejects.toMatchObject({ code: "Invalid" });
    const typed = adapter.resumableUpload?.("big.bin", {});
    await expect(
      typed?.begin({ contentType: "text/é", total: 10 })
    ).rejects.toMatchObject({ code: "Invalid" });
    await expect(
      adapter.signedUploadUrl("k.txt", {
        contentType: "text/plain\nx",
        expiresIn: 60,
      })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("control characters and invalid key names are refused too", async () => {
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    await expect(
      adapter.upload("k.txt", "hi", { metadata: { note: "a\r\nb" } })
    ).rejects.toMatchObject({ code: "Invalid" });
    await expect(
      adapter.upload("k.txt", "hi", { metadata: { "bad key": "v" } })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/can't be sent as an HTTP header name/u),
    });
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("conditional uploads and resumable sessions check metadata first", async () => {
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    const conditional = requireNativeConditional(adapter);
    await expect(
      conditional.create("k.txt", "hi", { metadata: { title: "日本" } })
    ).rejects.toMatchObject({ code: "Invalid" });

    const driver = adapter.resumableUpload?.("big.bin", {
      metadata: { title: "日本" },
    });

    await expect(
      driver?.begin({ contentType: "application/octet-stream", total: 10 })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("driving a resumable driver before begin() or adopt() is Invalid", async () => {
    const driver = rbAdapter().resumableUpload?.("big.bin", {});

    if (!driver || driver.mode !== "parts") {
      throw new Error("expected a parts-mode resumable driver");
    }

    await expect(driver.probe()).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/has no session/u),
    });
    await expect(
      driver.uploadPart({ data: new Uint8Array(1), partNumber: 1 })
    ).rejects.toMatchObject({ code: "Invalid" });
    // Nothing was created, so there is nothing to abort.
    await expect(driver.discard()).resolves.toBeUndefined();
    expect(s3Mock.calls()).toHaveLength(0);
  });

  test("begin() carries cacheControl onto CreateMultipartUpload", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });

    const driver = rbAdapter().resumableUpload?.("big.bin", {
      cacheControl: "max-age=60",
    });

    await driver?.begin({ contentType: "video/mp4", total: 10 });
    const [create] = s3Mock.commandCalls(CreateMultipartUploadCommand);
    expect(create?.args[0].input).toMatchObject({
      CacheControl: "max-age=60",
      ContentType: "video/mp4",
    });
  });
});

// A typed-array view that reports `byteLength` bytes without allocating
// them: lib-storage is stubbed, so nothing ever reads the body.
const sizedBody = (byteLength: number): Uint8Array =>
  Object.create(Uint8Array.prototype, {
    byteLength: { value: byteLength },
  }) as Uint8Array;

// A bodyless 403, as a HEAD the principal isn't allowed to make returns.
const headDenied = () =>
  Object.assign(new Error("UnknownError"), {
    $metadata: { httpStatusCode: 403 },
    name: "Forbidden",
  });

// AWS's refusal of a CopyObject source over 5 GiB.
const copySourceTooLarge = () =>
  Object.assign(
    new Error(
      "The specified copy source is larger than the maximum allowable size for a copy source: 5368709120"
    ),
    { $metadata: { httpStatusCode: 400 }, name: "InvalidRequest" }
  );

describe("s3 multipart part sizing", () => {
  const MIB = 1024 * 1024;
  const GIB = 1024 * MIB;

  test("a partSize under 5 MiB is raised to S3's minimum instead of failing every attempt", async () => {
    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
    });

    await files.upload("k.bin", new Uint8Array(3 * MIB), {
      multipart: { partSize: MIB },
    });
    expect(FakeUpload.lastOptions?.partSize).toBe(5 * MIB);
  });

  test("an explicit partSize grows to fit 10,000 parts when the length is known, capped at 5 GiB", async () => {
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    // 60 GiB at 5 MiB would need 12,288 parts.
    await adapter.upload("big.bin", sizedBody(60 * GIB), {
      multipart: { partSize: 5 * MIB },
    });
    expect(FakeUpload.lastOptions?.partSize).toBe(
      Math.ceil((60 * GIB) / 10_000)
    );
    // A larger explicit size is kept as-is.
    await adapter.upload("big.bin", sizedBody(60 * GIB), {
      multipart: { partSize: 64 * MIB },
    });
    expect(FakeUpload.lastOptions?.partSize).toBe(64 * MIB);
    // Never past S3's 5 GiB part maximum.
    await adapter.upload("big.bin", sizedBody(GIB), {
      multipart: { partSize: 6 * GIB },
    });
    expect(FakeUpload.lastOptions?.partSize).toBe(5 * GIB);
  });

  test("an unsized stream keeps the clamped partSize (its length can't be fitted)", async () => {
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 3 });
    await adapter.upload(
      "s.bin",
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array(3));
          controller.close();
        },
      }),
      { multipart: { partSize: MIB } }
    );
    expect(FakeUpload.lastOptions?.partSize).toBe(5 * MIB);
  });
});

describe("s3 resumable complete() after the object committed", () => {
  const FIVE_MIB = 5 * 1024 * 1024;
  test("a HEAD the principal can't make doesn't fail the finished upload", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).rejects(headDenied());
    const files = new Files({ adapter: rbAdapter() });
    const control = new UploadControl();

    const result = await files.upload(
      "big.bin",
      new Blob([new Uint8Array(FIVE_MIB + 10)], { type: "video/webm" }),
      { control, multipart: { partSize: FIVE_MIB } }
    );

    expect(result).toMatchObject({
      contentType: "video/webm",
      etag: "final",
      key: "big.bin",
      size: FIVE_MIB + 10,
    });
    expect(control.status).toBe("completed");
    expect(s3Mock.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(1);
  });

  test("a HEAD that finds another writer's object doesn't describe this upload", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 38,
      ContentType: "text/html",
      ETag: '"theirs"',
      LastModified: new Date(1_700_000_000_000),
    });

    const result = await new Files({ adapter: rbAdapter() }).upload(
      "a.json",
      "{}",
      { contentType: "application/json", control: new UploadControl() }
    );

    expect(result).toEqual({
      contentType: "application/json",
      etag: "final",
      key: "a.json",
      size: 2,
    });
  });

  test("a HEAD that outlasts the timeout doesn't fail the finished upload", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(UploadPartCommand).resolves({ ETag: '"p"' });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).callsFake(
      () =>
        // oxlint-disable-next-line promise/avoid-new -- a HEAD that never answers
        new Promise<never>(() => {
          // Never settles.
        })
    );
    const control = new UploadControl();

    const result = await new Files({ adapter: rbAdapter() }).upload(
      "a.txt",
      "hello",
      { control, timeout: 50 }
    );

    expect(result).toMatchObject({ etag: "final", key: "a.txt", size: 5 });
    expect(control.status).toBe("completed");
  });

  test("a resumed session whose HEAD fails reports the summed parts and a type from the key", async () => {
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).rejects(headDenied());
    const driver = rbAdapter().resumableUpload?.("clip.mp4", {});

    if (!driver || driver.mode !== "parts") {
      throw new Error("expected a parts-mode resumable driver");
    }

    driver.adopt({
      bucket: "rb",
      key: "clip.mp4",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "u1",
    });
    expect(
      await driver.complete([
        { etag: '"a"', partNumber: 1, size: FIVE_MIB },
        { etag: '"b"', partNumber: 2, size: 7 },
      ])
    ).toEqual({
      contentType: "video/mp4",
      etag: "final",
      key: "clip.mp4",
      size: FIVE_MIB + 7,
    });
  });

  test("a failed CompleteMultipartUpload still rejects, without a HEAD", async () => {
    s3Mock.on(CompleteMultipartUploadCommand).rejects(
      Object.assign(new Error("The specified upload does not exist."), {
        $metadata: { httpStatusCode: 404 },
        name: "NoSuchUpload",
      })
    );
    const driver = rbAdapter().resumableUpload?.("big.bin", {});
    driver?.adopt({
      bucket: "rb",
      key: "big.bin",
      partSize: FIVE_MIB,
      provider: "s3",
      uploadId: "gone",
    });
    await expect(driver?.complete([])).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  test("a HEAD without a Content-Type falls back to the session's type", async () => {
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "u1" });
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"final"' });
    s3Mock.on(HeadObjectCommand).resolves({ ETag: '"final"' });
    const driver = rbAdapter().resumableUpload?.("big.bin", {});
    await driver?.begin({ contentType: "text/csv", total: 3 });
    expect(
      await driver?.complete([{ etag: '"a"', partNumber: 1, size: 3 }])
    ).toMatchObject({ contentType: "text/csv", size: 3 });
  });
});

describe("s3 error classification", () => {
  test("an expired or invalid session token (HTTP 400) is Unauthorized, not retried", async () => {
    for (const name of ["ExpiredToken", "InvalidToken"]) {
      s3Mock.reset();
      s3Mock.on(ListObjectsV2Command).rejects(
        Object.assign(new Error("The provided token has expired."), {
          $metadata: { httpStatusCode: 400 },
          name,
        })
      );

      const files = new Files({
        adapter: s3({ bucket: "b", region: "us-east-1" }),
        retries: 3,
      });

      // oxlint-disable-next-line no-await-in-loop -- one code at a time
      await expect(files.list()).rejects.toMatchObject({
        code: "Unauthorized",
      });
      expect(s3Mock.commandCalls(ListObjectsV2Command)).toHaveLength(1);
    }
  });

  test("a range past the end of the object (416 InvalidRange) is Invalid, and not retried", async () => {
    s3Mock.on(GetObjectCommand).rejects(
      Object.assign(new Error("The requested range is not satisfiable"), {
        $metadata: { httpStatusCode: 416 },
        name: "InvalidRange",
      })
    );

    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
      retries: 3,
    });

    await expect(
      files.download("small.txt", { range: { start: 10 } })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: "The requested range is not satisfiable",
      permanent: true,
    });
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(1);
    // The wrapper's relabeled mapper and mapS3Error's per-code messages agree.
    const bare = { $metadata: { httpStatusCode: 416 } };
    expect(mapS3Error(bare, { Provider: "range" })).toMatchObject({
      code: "Invalid",
      message: "range starts past the end of the object",
    });
    await expect(
      s3({
        bucket: "b",
        defaultProviderMessage: "Wasabi error",
        region: "us-east-1",
      }).download("small.txt", { range: { start: 10 } })
    ).rejects.toMatchObject({ code: "Invalid", permanent: true });
  });
});

describe("s3 presigned URL lifetimes", () => {
  test("a zero, negative, fractional, or NaN expiresIn is refused, per call or as the default", async () => {
    const credentials = { accessKeyId: "AKID", secretAccessKey: "SECRET" };
    const adapter = s3({ bucket: "b", credentials, region: "us-east-1" });

    for (const expiresIn of [0, -5, 1.5, Number.NaN]) {
      const invalid = {
        code: "Invalid",
        message: expect.stringMatching(
          /^S3 error: a presigned URL's expiry must be a whole number of seconds, at least 1/u
        ),
      };

      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      await expect(adapter.url("k.txt", { expiresIn })).rejects.toMatchObject(
        invalid
      );
      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      await expect(
        s3({
          bucket: "b",
          credentials,
          defaultUrlExpiresIn: expiresIn,
          region: "us-east-1",
        }).url("k.txt")
      ).rejects.toMatchObject(invalid);
      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      await expect(
        adapter.signedUploadUrl("k.txt", { expiresIn })
      ).rejects.toMatchObject(invalid);
    }

    expect(await adapter.url("k.txt", { expiresIn: 1 })).toContain(
      "X-Amz-Expires=1&"
    );
  });
});

describe("s3 copies over CopyObject's 5 GiB ceiling", () => {
  const GIB = 1024 * 1024 * 1024;
  const PART = 512 * 1024 * 1024;

  const source = {
    CacheControl: "max-age=60",
    ContentDisposition: 'attachment; filename="v.mp4"',
    ContentEncoding: "identity",
    ContentLanguage: "en",
    ContentLength: 6 * GIB + 1,
    ContentType: "video/mp4",
    ETag: '"src-etag"',
    Expires: new Date(0),
    Metadata: { owner: "ana" },
  };

  const mockMultipartCopy = () => {
    s3Mock.on(CopyObjectCommand).rejects(copySourceTooLarge());
    s3Mock.on(HeadObjectCommand).resolves(source);
    s3Mock.on(CreateMultipartUploadCommand).resolves({ UploadId: "copy-1" });
    s3Mock
      .on(UploadPartCopyCommand)
      .callsFake((input: { PartNumber?: number }) => ({
        CopyPartResult: { ETag: `"part-${input.PartNumber}"` },
      }));
    s3Mock.on(CompleteMultipartUploadCommand).resolves({ ETag: '"done"' });
    s3Mock.on(AbortMultipartUploadCommand).resolves({});
  };

  test("copy() falls back to a server-side multipart copy that carries the source's headers", async () => {
    mockMultipartCopy();

    const files = new Files({
      adapter: s3({ bucket: "b", region: "us-east-1" }),
    });

    await files.copy("big video.mp4", "copy.mp4");

    const [create] = s3Mock.commandCalls(CreateMultipartUploadCommand);
    expect(create?.args[0].input).toEqual({
      Bucket: "b",
      CacheControl: "max-age=60",
      ContentDisposition: 'attachment; filename="v.mp4"',
      ContentEncoding: "identity",
      ContentLanguage: "en",
      ContentType: "video/mp4",
      Expires: new Date(0),
      Key: "copy.mp4",
      Metadata: { owner: "ana" },
    });

    const parts = s3Mock
      .commandCalls(UploadPartCopyCommand)
      .map((call) => call.args[0].input);

    // 6 GiB + 1 byte in 512 MiB parts: 12 full parts and a 1-byte tail.
    expect(parts).toHaveLength(13);
    expect(parts[0]).toEqual({
      Bucket: "b",
      CopySource: "b/big%20video.mp4",
      // AWS: pinned to the HEAD's ETag, so a mid-copy overwrite can't splice.
      CopySourceIfMatch: '"src-etag"',
      CopySourceRange: `bytes=0-${PART - 1}`,
      Key: "copy.mp4",
      PartNumber: 1,
      UploadId: "copy-1",
    });
    expect(parts[12]?.CopySourceRange).toBe(`bytes=${6 * GIB}-${6 * GIB}`);
    const [complete] = s3Mock.commandCalls(CompleteMultipartUploadCommand);
    expect(complete?.args[0].input.MultipartUpload?.Parts?.[12]).toEqual({
      ETag: '"part-13"',
      PartNumber: 13,
    });
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(0);
  });

  test("an S3-compatible endpoint copies without the ETag pin, and a bare source sends no headers", async () => {
    mockMultipartCopy();
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 5 * GIB + 1 });

    const adapter = s3({
      bucket: "b",
      endpoint: "https://storage.example.test",
      forcePathStyle: true,
      region: "us-east-1",
    });

    await adapter.copy("a", "b");
    expect(
      s3Mock.commandCalls(CreateMultipartUploadCommand)[0]?.args[0].input
    ).toEqual({ Bucket: "b", Key: "b" });
    const parts = s3Mock.commandCalls(UploadPartCopyCommand);
    expect(parts).toHaveLength(11);
    expect(parts[0]?.args[0].input.CopySourceIfMatch).toBeUndefined();
  });

  test("a failed part copy aborts the upload and surfaces the part's error", async () => {
    mockMultipartCopy();
    s3Mock.on(UploadPartCopyCommand).rejects(
      Object.assign(new Error("At least one of the preconditions failed"), {
        $metadata: { httpStatusCode: 412 },
        name: "PreconditionFailed",
      })
    );
    // An abort that fails too doesn't mask the copy's own failure.
    s3Mock.on(AbortMultipartUploadCommand).rejects(new Error("abort failed"));
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    await expect(adapter.copy("a", "b")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(s3Mock.commandCalls(AbortMultipartUploadCommand)).toHaveLength(1);
    expect(
      s3Mock.commandCalls(AbortMultipartUploadCommand)[0]?.args[0].input
    ).toEqual({ Bucket: "b", Key: "b", UploadId: "copy-1" });
    expect(s3Mock.commandCalls(CompleteMultipartUploadCommand)).toHaveLength(0);
  });

  test("a CreateMultipartUpload without an UploadId is a Provider error", async () => {
    mockMultipartCopy();
    s3Mock.on(CreateMultipartUploadCommand).resolves({});
    await expect(
      s3({ bucket: "b", region: "us-east-1" }).copy("a", "b")
    ).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringMatching(/returned no UploadId/u),
    });
    expect(s3Mock.commandCalls(UploadPartCopyCommand)).toHaveLength(0);
  });

  test("an InvalidRequest that isn't about size keeps the original error", async () => {
    mockMultipartCopy();
    const adapter = s3({ bucket: "b", region: "us-east-1" });
    // A small source: the 400 was about something else.
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 10 });
    await expect(adapter.copy("a", "b")).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringMatching(/larger than the maximum/u),
    });
    // A source that can't be read: the copy's error stands too.
    s3Mock.on(HeadObjectCommand).rejects(new Error("head failed"));
    await expect(adapter.copy("a", "b")).rejects.toMatchObject({
      message: expect.stringMatching(/larger than the maximum/u),
    });
    // A HEAD with no length reads as empty.
    s3Mock.on(HeadObjectCommand).resolves({});
    await expect(adapter.copy("a", "b")).rejects.toMatchObject({
      code: "Provider",
    });
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });

  test("a conditional copy of an oversized source is Unsupported, not retried", async () => {
    mockMultipartCopy();

    const conditional = requireNativeConditional(
      s3({ bucket: "b", region: "us-east-1" })
    );

    await expect(
      conditional.copy.run("big.mp4", "copy.mp4", {
        destination: { type: "create" },
        source: { etag: "src-etag" },
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/limits to 5 GiB sources/u),
    });
    expect(s3Mock.commandCalls(CreateMultipartUploadCommand)).toHaveLength(0);
  });
});
