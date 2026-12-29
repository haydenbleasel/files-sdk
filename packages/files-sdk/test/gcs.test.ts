import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
import { PassThrough, pipeline, Readable, Writable } from "node:stream";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";

const STABLE_UPDATED = "2024-01-02T03:04:05.000Z";
const STABLE_UPDATED_MS = new Date(STABLE_UPDATED).getTime();

const baseMetadata = (name: string) => ({
  bucket: "uploads",
  contentType: "text/plain",
  etag: `etag-${name}`,
  metadata: { foo: "bar" },
  name,
  size: "5",
  updated: STABLE_UPDATED,
});

const downloadMock = mock(() =>
  Promise.resolve([Buffer.from("hello")] as [Buffer])
);

const existsMock = mock(() => Promise.resolve([true] as [boolean]));

const getMetadataMock = mock(() =>
  Promise.resolve([baseMetadata("a.txt")] as const)
);

const deleteMock = mock(async () => {});
const copyMock = mock(async (_dest: unknown) => {});

const getSignedUrlMock = mock((opts: { action?: string; version?: string }) =>
  Promise.resolve([
    `https://signed.example.com/${opts.action ?? "read"}?v=${opts.version}`,
  ] as [string])
);

const generateSignedPostPolicyV4Mock = mock((_opts: unknown) =>
  Promise.resolve([
    {
      fields: { key: "a.txt", policy: "abc" },
      url: "https://gcs.example.com/policy",
    },
  ])
);

const createReadStreamMock = mock(() => Readable.from([Buffer.from("hello")]));

// Bytes the default write stream received, so tests can inspect the upload
// body (the adapter writes every upload through `createWriteStream`).
let writtenChunks: Buffer[] = [];

const recordingStream = () => {
  const pt = new PassThrough();
  pt.on("data", (chunk: Buffer) => writtenChunks.push(chunk));

  return pt;
};

const createWriteStreamMock = mock((_opts?: unknown) => recordingStream());

// The object resource the "server" answers an upload with. The real SDK stores
// it on `file.metadata` before the write stream finishes.
let uploadResponse = (name: string): Record<string, unknown> =>
  baseMetadata(name);

const lastWriteOpts = () =>
  createWriteStreamMock.mock.calls.at(-1)?.[0] as {
    contentType: string;
    resumable: boolean;
    metadata: { cacheControl?: string; metadata?: Record<string, string> };
  };

const createResumableUploadMock = mock(() =>
  Promise.resolve([
    "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
  ] as [string])
);

const makeFile = (name: string, populateMetadata = false) => {
  const file = {
    copy: copyMock,
    createReadStream: createReadStreamMock,
    createResumableUpload: createResumableUploadMock,
    createWriteStream: (opts?: unknown) => {
      const stream = createWriteStreamMock(opts);
      stream.once("finish", () => {
        file.metadata = uploadResponse(name);
      });

      return stream;
    },
    delete: deleteMock,
    download: downloadMock,
    exists: existsMock,
    generateSignedPostPolicyV4: generateSignedPostPolicyV4Mock,
    getMetadata: getMetadataMock,
    getSignedUrl: getSignedUrlMock,
    metadata: (populateMetadata ? baseMetadata(name) : {}) as Record<
      string,
      unknown
    >,
    name,
  };

  return file;
};

const bucketFileMock = mock((name: string) => makeFile(name));

const getFilesMock = mock((_opts?: unknown) =>
  Promise.resolve([
    [makeFile("a/1.txt", true), makeFile("a/2.txt", true)],
    null,
    {},
  ])
);

// The real `Storage` SDK class exposes `bucket` as an instance method, and
// the adapter calls it via `new Storage(...).bucket(...)`. Keeping the same
// shape here means the stub method doesn't read `this` — silence the rule.
// oxlint-disable-next-line class-methods-use-this
class StorageStub {
  static lastOpts?: Record<string, unknown>;
  constructor(opts: Record<string, unknown>) {
    StorageStub.lastOpts = opts;
  }
  // oxlint-disable-next-line class-methods-use-this
  bucket(_name: string) {
    return {
      file: bucketFileMock,
      getFiles: getFilesMock,
    };
  }
}

mock.module("@google-cloud/storage", () => ({
  Storage: StorageStub,
}));

const { gcs, mapGCSError } = await import("../src/gcs/index.js");

beforeEach(() => {
  writtenChunks = [];
  uploadResponse = baseMetadata;
  downloadMock.mockClear();
  existsMock.mockClear();
  getMetadataMock.mockClear();
  deleteMock.mockClear();
  copyMock.mockClear();
  getSignedUrlMock.mockClear();
  generateSignedPostPolicyV4Mock.mockClear();
  createReadStreamMock.mockClear();
  createWriteStreamMock.mockClear();
  createResumableUploadMock.mockClear();
  createResumableUploadMock.mockImplementation(() =>
    Promise.resolve([
      "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
    ] as [string])
  );
  bucketFileMock.mockClear();
  getFilesMock.mockClear();
  // Restore default implementations so `mockImplementationOnce` from a
  // previous test doesn't bleed over.
  downloadMock.mockImplementation(() =>
    Promise.resolve([Buffer.from("hello")] as [Buffer])
  );
  existsMock.mockImplementation(() => Promise.resolve([true] as [boolean]));
  getMetadataMock.mockImplementation(() =>
    Promise.resolve([baseMetadata("a.txt")] as const)
  );
  deleteMock.mockImplementation(async () => {});
  copyMock.mockImplementation(async () => {});
  getSignedUrlMock.mockImplementation(
    (opts: { action?: string; version?: string }) =>
      Promise.resolve([
        `https://signed.example.com/${opts.action ?? "read"}?v=${opts.version}`,
      ] as [string])
  );
  generateSignedPostPolicyV4Mock.mockImplementation(() =>
    Promise.resolve([
      {
        fields: { key: "a.txt", policy: "abc" },
        url: "https://gcs.example.com/policy",
      },
    ])
  );
  createReadStreamMock.mockImplementation(() =>
    Readable.from([Buffer.from("hello")])
  );
  createWriteStreamMock.mockImplementation(() => recordingStream());
  getFilesMock.mockImplementation(() =>
    Promise.resolve([
      [makeFile("a/1.txt", true), makeFile("a/2.txt", true)],
      null,
      {},
    ])
  );
});

// A write stream that accepts nothing until destroyed, like an upload
// request still in flight.
const stalledStream = () => {
  const stream = new Writable({
    write() {
      // never completes
    },
  });

  createWriteStreamMock.mockImplementationOnce(
    () => stream as unknown as PassThrough
  );

  return stream;
};

const missing = (message: string) => () =>
  Promise.reject(Object.assign(new Error(message), { code: 404 }));

describe("gcs adapter", () => {
  test("missing bucket throws at construction", () => {
    expect(() => gcs({ bucket: "" })).toThrow(/bucket/u);
    expect(() => gcs({ bucket: "" })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("construction with no credentials lets the SDK fall back to ADC", () => {
    const adapter = gcs({ bucket: "uploads" });
    expect(adapter.name).toBe("gcs");
    expect(adapter.bucket).toBe("uploads");
    // Storage gets called with no auth fields when none were passed.
    expect(StorageStub.lastOpts).toBeDefined();
    expect(StorageStub.lastOpts).not.toHaveProperty("keyFilename");
    expect(StorageStub.lastOpts).not.toHaveProperty("credentials");
  });

  test("construction with explicit projectId is forwarded to the Storage client", () => {
    gcs({ bucket: "uploads", projectId: "my-proj" });
    expect(StorageStub.lastOpts?.projectId).toBe("my-proj");
  });

  test("construction with keyFilename is forwarded to the Storage client", () => {
    gcs({ bucket: "uploads", keyFilename: "/path/to/sa.json" });
    expect(StorageStub.lastOpts?.keyFilename).toBe("/path/to/sa.json");
  });

  test("construction with inline credentials is forwarded to the Storage client", () => {
    gcs({
      bucket: "uploads",
      credentials: {
        client_email: "sa@my-proj.iam.gserviceaccount.com",
        private_key:
          "-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n",
      },
    });

    const creds = StorageStub.lastOpts?.credentials as {
      client_email: string;
      private_key: string;
    };

    expect(creds.client_email).toBe("sa@my-proj.iam.gserviceaccount.com");
    expect(creds.private_key).toMatch(/BEGIN PRIVATE KEY/u);
  });

  test("upload returns metadata from the post-save getMetadata round trip", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const result = await files.upload("a.txt", "hello", {
      cacheControl: "public, max-age=60",
      contentType: "text/plain",
      metadata: { author: "me" },
    });

    expect(result.key).toBe("a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toBe("etag-a.txt");
    expect(result.lastModified).toBe(STABLE_UPDATED_MS);

    expect(createWriteStreamMock).toHaveBeenCalledTimes(1);
    // etag/lastModified come from the upload response, not a second read.
    expect(getMetadataMock).not.toHaveBeenCalled();
    const o = lastWriteOpts();
    expect(o.contentType).toBe("text/plain");
    expect(o.resumable).toBe(false);
    expect(o.metadata.cacheControl).toBe("public, max-age=60");
    expect(o.metadata.metadata).toEqual({ author: "me" });
  });

  test("upload of a Uint8Array writes the bytes in one chunk", async () => {
    const adapter = gcs({ bucket: "uploads" });
    await adapter.upload("a.bin", new Uint8Array([1, 2, 3, 4]));
    expect(writtenChunks).toHaveLength(1);
    expect(Buffer.concat(writtenChunks)).toEqual(Buffer.from([1, 2, 3, 4]));
    expect(lastWriteOpts().resumable).toBe(false);
  });

  test("upload of a ReadableStream pipes through createWriteStream and reports authoritative size", async () => {
    const adapter = gcs({ bucket: "uploads" });

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello"));
        c.close();
      },
    });

    const result = await adapter.upload("s.txt", stream);
    expect(createWriteStreamMock).toHaveBeenCalledTimes(1);
    // For streams we have no local content-length; the value comes from
    // the upload response's object resource.
    expect(result.size).toBe(5);
    expect(result.etag).toBe("etag-s.txt");
    expect(getMetadataMock).not.toHaveBeenCalled();
  });

  test("forwards resumable-upload progress to onProgress", async () => {
    // The resumable write stream emits 'progress' with cumulative bytesWritten.
    createWriteStreamMock.mockImplementationOnce(() => {
      const pt = new PassThrough();
      let written = 0;
      pt.on("data", (chunk: Buffer) => {
        written += chunk.length;
        pt.emit("progress", { bytesWritten: written });
      });

      return pt;
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const events: { loaded: number; total?: number }[] = [];
    await files.upload("a.txt", "hello", {
      onProgress: (p) => events.push(p),
    });
    expect(createWriteStreamMock).toHaveBeenCalledTimes(1);
    expect(events).toEqual([{ loaded: 5, total: 5 }]);
  });

  test("stream-body progress carries no total", async () => {
    createWriteStreamMock.mockImplementationOnce(() => {
      const pt = new PassThrough();
      let written = 0;
      pt.on("data", (chunk: Buffer) => {
        written += chunk.length;
        pt.emit("progress", { bytesWritten: written });
      });

      return pt;
    });
    const adapter = gcs({ bucket: "uploads" });

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode("hello"));
        c.close();
      },
    });

    const events: { loaded: number; total?: number }[] = [];
    await adapter.upload("s.txt", stream, {
      onProgress: (p) => events.push(p),
    });
    expect(events).toEqual([{ loaded: 5 }]);
  });

  test("multipart: true uploads via a resumable createWriteStream", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const result = await files.upload("a.txt", "hello", { multipart: true });
    expect(createWriteStreamMock).toHaveBeenCalledTimes(1);

    const opts = (createWriteStreamMock.mock.calls as unknown[][])[0]?.[0] as
      | { resumable: boolean; chunkSize?: number }
      | undefined;

    expect(opts?.resumable).toBe(true);
    expect(opts?.chunkSize).toBeUndefined();
    expect(result.size).toBe(5);
  });

  test("multipart partSize sets a 256 KiB-aligned chunkSize", async () => {
    const adapter = gcs({ bucket: "uploads" });
    await adapter.upload("a.txt", "hello", {
      multipart: { partSize: 1024 * 1024 },
    });

    const opts = (createWriteStreamMock.mock.calls as unknown[][])[0]?.[0] as
      | { resumable: boolean; chunkSize?: number }
      | undefined;

    expect(opts?.resumable).toBe(true);
    expect(opts?.chunkSize).toBe(1024 * 1024);
  });

  test("a create-only service account's upload succeeds without reading the object back", async () => {
    // "Storage Object Creator" can write but not read objects: a follow-up
    // getMetadata would answer 403 although the object landed.
    getMetadataMock.mockImplementation(() =>
      Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
    );
    const result = await gcs({ bucket: "uploads" }).upload("a.txt", "hello");
    expect(result).toEqual({
      contentType: "text/plain; charset=utf-8",
      etag: "etag-a.txt",
      key: "a.txt",
      lastModified: STABLE_UPDATED_MS,
      size: 5,
    });
    expect(getMetadataMock).not.toHaveBeenCalled();
  });

  test("an upload response without an etag falls back to a best-effort read", async () => {
    uploadResponse = () => ({});
    const result = await gcs({ bucket: "uploads" }).upload("a.txt", "hello");
    expect(getMetadataMock).toHaveBeenCalledTimes(1);
    expect(result.etag).toBe("etag-a.txt");
  });

  test("a failed fallback read still reports the landed upload", async () => {
    uploadResponse = () => ({});
    getMetadataMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
    );
    const result = await gcs({ bucket: "uploads" }).upload("a.txt", "hello");
    expect(result).toEqual({
      contentType: "text/plain; charset=utf-8",
      key: "a.txt",
      size: 5,
    });
  });

  describe("upload abort", () => {
    test("aborting a buffered upload destroys the write stream and rejects as aborted", async () => {
      const stalled = stalledStream();
      const controller = new AbortController();

      const pending = gcs({ bucket: "uploads" }).upload("a.txt", "hello", {
        signal: controller.signal,
      });

      await Bun.sleep(5);
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toMatchObject({
        aborted: true,
        code: "Provider",
        message: "Operation aborted: stop",
      });
      expect(stalled.destroyed).toBe(true);
      expect(getMetadataMock).not.toHaveBeenCalled();
    });

    test("aborting a streamed upload cancels the source body", async () => {
      const stalled = stalledStream();
      let cancelled: unknown;

      const body = new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancelled = reason;
        },
        pull(controller) {
          controller.enqueue(new Uint8Array([1]));
        },
      });

      const controller = new AbortController();

      const pending = gcs({ bucket: "uploads" }).upload("s.bin", body, {
        signal: controller.signal,
      });

      await Bun.sleep(5);
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toMatchObject({ aborted: true });
      expect(stalled.destroyed).toBe(true);
      expect(cancelled).toBeDefined();
    });

    test("the abort listener is detached once the upload settles", async () => {
      const { signal } = new AbortController();
      const counts = { added: 0, removed: 0 };
      const add = signal.addEventListener.bind(signal);
      const remove = signal.removeEventListener.bind(signal);
      signal.addEventListener = ((...args: Parameters<typeof add>) => {
        counts.added += 1;
        add(...args);
      }) as typeof signal.addEventListener;
      signal.removeEventListener = ((...args: Parameters<typeof remove>) => {
        counts.removed += 1;
        remove(...args);
      }) as typeof signal.removeEventListener;
      await gcs({ bucket: "uploads" }).upload("a.txt", "hello", { signal });
      expect(counts.added).toBeGreaterThan(0);
      expect(counts.removed).toBe(counts.added);
    });
  });

  test("download returns a buffered StoredFile whose text matches the body", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("hello");
    expect(got.size).toBe(5);
    expect(got.type).toBe("text/plain");
    expect(got.etag).toBe("etag-a.txt");
    expect(got.metadata).toEqual({ foo: "bar" });
  });

  test("download as: 'stream' returns a streaming StoredFile and skips file.download", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const got = await files.download("a.txt", { as: "stream" });
    expect(downloadMock).not.toHaveBeenCalled();
    // The stream factory is lazy — calling .stream() is what triggers
    // createReadStream, not the download() call itself.
    const reader = got.stream().getReader();
    expect(createReadStreamMock).toHaveBeenCalledTimes(1);
    let total = 0;

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- sequentially draining a stream reader
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        total += value.byteLength;
      }
    }

    expect(total).toBe(5);
  });

  test("range forwards inclusive start/end to file.download (buffer)", async () => {
    downloadMock.mockImplementationOnce(
      (opts?: { start?: number; end?: number }) => {
        const full = Buffer.from("hello");

        const slice = full.subarray(
          opts?.start ?? 0,
          opts?.end === undefined ? undefined : opts.end + 1
        );

        return Promise.resolve([slice] as [Buffer]);
      }
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const got = await files.download("a.txt", { range: { end: 3, start: 1 } });
    expect(downloadMock).toHaveBeenCalledWith({ end: 3, start: 1 });
    expect(await got.text()).toBe("ell");
    expect(got.size).toBe(3);
  });

  test("aborting ends a streamed download, read or not", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    for (const readFirst of [true, false]) {
      const source = new PassThrough();
      source.write("hello");
      createReadStreamMock.mockImplementationOnce(() => source);

      const caller = new AbortController();

      // oxlint-disable-next-line eslint/no-await-in-loop -- each read consumes its own one-shot stream mock
      const got = await files.download("a.txt", {
        as: "stream",
        signal: caller.signal,
      });

      const reader = got.stream().getReader();

      if (readFirst) {
        // oxlint-disable-next-line eslint/no-await-in-loop -- the abort has to come after this read
        const { value } = await reader.read();
        expect(value).toEqual(new Uint8Array(Buffer.from("hello")));
      }

      caller.abort();
      // oxlint-disable-next-line eslint/no-await-in-loop -- one stream at a time
      await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
      expect(source.destroyed).toBe(true);
    }
  });

  test("dropping a download closes its own connection, not the shared agent", async () => {
    const source = new PassThrough();
    const connection = new PassThrough();
    const agent = { destroy: mock() };

    // What the SDK streams from: node-fetch 2 pipes the connection into it, and
    // doesn't close that when it goes.
    const response = Object.assign(connection.pipe(new PassThrough()), {
      request: { agent } as { agent?: typeof agent },
    });

    connection.write("hello");
    createReadStreamMock.mockImplementationOnce(() => source);

    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const got = await files.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    source.emit("response", response);

    // As the SDK does with a response, down to the agent.
    const ended = Promise.withResolvers<null>();

    pipeline(response, source, () => {
      response.request.agent?.destroy();
      ended.resolve(null);
    });

    await reader.read();
    await reader.cancel();
    await ended.promise;
    expect(agent.destroy).not.toHaveBeenCalled();
    expect(connection.destroyed).toBe(true);
  });

  test("a streamed gzip object doesn't claim its compressed size", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    for (const options of [{}, { range: { start: 2 } }]) {
      getMetadataMock.mockImplementationOnce(() =>
        Promise.resolve([
          { ...baseMetadata("a.txt"), contentEncoding: "gzip" },
        ] as const)
      );

      // oxlint-disable-next-line eslint/no-await-in-loop -- each read consumes its own one-shot metadata mock
      const got = await files.download("a.txt", { as: "stream", ...options });
      expect(got.size).toBe(0);
      expect(got.type).toBe("text/plain");
    }

    // head() still reports what's stored.
    const info = await files.head("a.txt");
    expect(info.size).toBe(5);
  });

  test("open-ended range streams from start and sizes via metadata", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const got = await files.download("a.txt", {
      as: "stream",
      range: { start: 2 },
    });

    // metadata size is 5, so bytes 2..EOF is 3 bytes.
    expect(got.size).toBe(3);
    got.stream().getReader();
    expect(createReadStreamMock).toHaveBeenCalledWith({ start: 2 });
  });

  test("a stream whose range starts past the end is Invalid", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(
      files.download("a.txt", { as: "stream", range: { start: 5 } })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("head returns metadata only and does not pre-fetch the body", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const info = await files.head("a.txt");
    expect(info.size).toBe(5);
    expect(info.contentType).toBe("text/plain");
    expect(info.etag).toBe("etag-a.txt");
    expect(info).not.toHaveProperty("text");
    expect(downloadMock).not.toHaveBeenCalled();
  });

  test("exists returns true/false from the SDK tuple response", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(files.exists("a.txt")).resolves.toBe(true);

    existsMock.mockImplementationOnce(() =>
      Promise.resolve([false] as [boolean])
    );
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("exists rethrows non-NotFound errors", async () => {
    existsMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(files.exists("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("exists swallows a NotFound *thrown* by file().exists()", async () => {
    // The SDK's exists() normally returns [false] for misses, but it can
    // throw a 404 in some configurations — adapter must still report `false`.
    existsMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("not found"), { code: 404 }))
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("delete delegates to file.delete()", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await files.delete("a.txt");
    expect(deleteMock).toHaveBeenCalledTimes(1);
    const [fileCall] = bucketFileMock.mock.calls;

    if (!fileCall) {
      throw new Error("expected bucket.file to have been called");
    }

    expect(fileCall[0]).toBe("a.txt");
  });

  test("copy delegates to srcFile.copy(destFile)", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await files.copy("a.txt", "b.txt");
    expect(copyMock).toHaveBeenCalledTimes(1);
    const fileNames = bucketFileMock.mock.calls.map((c) => c[0]);
    expect(fileNames).toContain("a.txt");
    expect(fileNames).toContain("b.txt");
  });

  test("list maps files into FileInfo items and forwards prefix/limit/cursor", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const out = await files.list({ cursor: "tok-1", limit: 10, prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt", "a/2.txt"]);
    const [getFilesCall] = getFilesMock.mock.calls;

    if (!getFilesCall) {
      throw new Error("expected getFiles to have been called");
    }

    const opts = getFilesCall[0] as {
      autoPaginate: boolean;
      prefix: string;
      maxResults: number;
      pageToken: string;
    };

    expect(opts.autoPaginate).toBe(false);
    expect(opts.prefix).toBe("a/");
    expect(opts.maxResults).toBe(10);
    expect(opts.pageToken).toBe("tok-1");
  });

  test("list forwards delimiter and maps apiResponse.prefixes", async () => {
    getFilesMock.mockImplementationOnce(() =>
      Promise.resolve([
        [makeFile("a/1.txt", true)],
        null,
        { prefixes: ["a/b/", "a/c/"] },
      ])
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const out = await files.list({ delimiter: "/", prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(out.prefixes).toEqual(["a/b/", "a/c/"]);
    const call = getFilesMock.mock.calls.at(-1);

    if (!call) {
      throw new Error("expected getFiles to have been called");
    }

    expect((call[0] as { delimiter?: string }).delimiter).toBe("/");
  });

  test("list returns the next pageToken as cursor when more pages exist", async () => {
    getFilesMock.mockImplementationOnce(() =>
      Promise.resolve([
        [makeFile("a/1.txt", true)],
        { pageToken: "next-tok" },
        {},
      ])
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const out = await files.list();
    expect(out.cursor).toBe("next-tok");
  });

  test("list omits cursor when the next query has no pageToken", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const out = await files.list();
    expect(out.cursor).toBeUndefined();
  });

  test("url returns publicBaseUrl when configured", async () => {
    const files = new Files({
      adapter: gcs({
        bucket: "uploads",
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    expect(getSignedUrlMock).not.toHaveBeenCalled();
  });

  test("url with expiresIn signs even when publicBaseUrl is set", async () => {
    const files = new Files({
      adapter: gcs({
        bucket: "uploads",
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    expect(getSignedUrlMock).not.toHaveBeenCalled();
    const before = Date.now();
    const url = await files.url("a.txt", { expiresIn: 60 });
    expect(url).toBe("https://signed.example.com/read?v=v4");
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const { expires } = signCall[0] as { expires: number };
    expect(expires).toBeLessThanOrEqual(before + 60_000 + 5000);
  });

  test("url tolerates a trailing slash on publicBaseUrl", async () => {
    const adapter = gcs({
      bucket: "uploads",
      publicBaseUrl: "https://cdn.example.com/",
    });

    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
  });

  test("url falls back to a signed read URL when publicBaseUrl is unset", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const url = await files.url("a.txt");
    expect(url).toBe("https://signed.example.com/read?v=v4");
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const opts = signCall[0] as {
      action: string;
      version: string;
      expires: number;
    };

    expect(opts.action).toBe("read");
    expect(opts.version).toBe("v4");
    // expires is ms-since-epoch in the future.
    expect(opts.expires).toBeGreaterThan(Date.now());
  });

  test("url honors a per-call expiresIn", async () => {
    const adapter = gcs({ bucket: "uploads" });
    const before = Date.now();
    await adapter.url("a.txt", { expiresIn: 60 });
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const { expires } = signCall[0] as { expires: number };
    // Roughly before + 60s, with a small slack for test execution time.
    expect(expires).toBeGreaterThanOrEqual(before + 60_000 - 1000);
    expect(expires).toBeLessThanOrEqual(before + 60_000 + 5000);
  });

  test("url with responseContentDisposition forces signing even when publicBaseUrl is set", async () => {
    const files = new Files({
      adapter: gcs({
        bucket: "uploads",
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    const url = await files.url("a.txt", {
      responseContentDisposition: "attachment",
    });

    expect(url).toContain("https://signed.example.com/read");
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const opts = signCall[0] as { responseDisposition: string };
    expect(opts.responseDisposition).toBe("attachment");
  });

  test("url binds responseContentType as responseType, forcing signing", async () => {
    const files = new Files({
      adapter: gcs({
        bucket: "uploads",
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    const url = await files.url("a.pdf", {
      responseContentType: "application/pdf",
    });

    expect(url).toContain("https://signed.example.com/read");
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const opts = signCall[0] as {
      responseDisposition?: string;
      responseType: string;
    };

    expect(opts.responseType).toBe("application/pdf");
    expect(opts.responseDisposition).toBeUndefined();
  });

  test("signedUploadUrl without maxSize returns a PUT URL", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const out = await files.signedUploadUrl("a.txt", {
      contentType: "image/png",
      expiresIn: 60,
    });

    expect(out.method).toBe("PUT");

    if (out.method !== "PUT") {
      throw new Error("expected PUT");
    }

    expect(out.url).toContain("https://signed.example.com/write");
    expect(out.headers).toEqual({ "Content-Type": "image/png" });
    const [signCall] = getSignedUrlMock.mock.calls;

    if (!signCall) {
      throw new Error("expected getSignedUrl to have been called");
    }

    const opts = signCall[0] as {
      action: string;
      version: string;
      contentType: string;
    };

    expect(opts.action).toBe("write");
    expect(opts.version).toBe("v4");
    expect(opts.contentType).toBe("image/png");
  });

  test("signedUploadUrl with maxSize returns a POST policy with content-length-range", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const out = await files.signedUploadUrl("a.txt", {
      contentType: "image/png",
      expiresIn: 60,
      maxSize: 5_000_000,
    });

    expect(out.method).toBe("POST");

    if (out.method !== "POST") {
      throw new Error("expected POST");
    }

    expect(out.url).toBe("https://gcs.example.com/policy");
    expect(out.fields.policy).toBe("abc");
    const [policyCall] = generateSignedPostPolicyV4Mock.mock.calls;

    if (!policyCall) {
      throw new Error(
        "expected generateSignedPostPolicyV4 to have been called"
      );
    }

    const opts = policyCall[0] as {
      conditions: unknown[][];
      fields?: Record<string, string>;
    };

    // Default minSize is 1 — we explicitly choose 1 over 0 so empty
    // uploads (a common silent-bug pattern) don't slip through.
    expect(opts.conditions[0]).toEqual(["content-length-range", 1, 5_000_000]);
    expect(opts.fields?.["content-type"]).toBe("image/png");
  });

  test("signedUploadUrl refuses a positive minSize without maxSize", async () => {
    // Only the POST policy `maxSize` selects carries a size range; the signed
    // PUT returned otherwise would accept the small upload it was told to
    // refuse.
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1024 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("gcs: `minSize`"),
    });
    expect(getSignedUrlMock).not.toHaveBeenCalled();

    // `minSize: 0` asks for nothing, so the PUT is still signed.
    const out = await files.signedUploadUrl("a.txt", {
      expiresIn: 60,
      minSize: 0,
    });

    expect(out.method).toBe("PUT");
  });

  test("signedUploadUrl with minSize: 0 allows empty uploads through the policy", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await files.signedUploadUrl("a.txt", {
      expiresIn: 60,
      maxSize: 1000,
      minSize: 0,
    });
    const [policyCall] = generateSignedPostPolicyV4Mock.mock.calls;

    if (!policyCall) {
      throw new Error(
        "expected generateSignedPostPolicyV4 to have been called"
      );
    }

    const opts = policyCall[0] as { conditions: unknown[][] };
    expect(opts.conditions[0]).toEqual(["content-length-range", 0, 1000]);
  });

  test("capabilities report V4 signing's 7-day expiry ceiling", () => {
    // `@google-cloud/storage` throws for a V4 signed URL or POST policy that
    // outlives 7 days, so the cap is enforced in code on every signing call.
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    expect(files.capabilities.signedUrl).toEqual({
      contentType: true,
      disposition: true,
      expiry: "exact",
      maxExpiresIn: 604_800,
      supported: true,
    });
    expect(files.capabilities.signedUpload).toEqual({
      contentType: true,
      maxExpiresIn: 604_800,
      maxSize: true,
      supported: true,
    });
  });

  test("an expiry past V4's 7-day ceiling throws Invalid before signing", async () => {
    // The SDK's own refusal is a plain Error (a retryable Provider), so the
    // adapter checks first — for url(), both signedUploadUrl() shapes, and a
    // too-long `defaultUrlExpiresIn`.
    const files = new Files({
      adapter: gcs({ bucket: "uploads" }),
      retries: 2,
    });

    const tooLong = 604_801;

    for (const call of [
      () => files.url("a.txt", { expiresIn: tooLong }),
      () => files.signedUploadUrl("a.txt", { expiresIn: tooLong }),
      () => files.signedUploadUrl("a.txt", { expiresIn: tooLong, maxSize: 10 }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal is checked in turn.
      await expect(call()).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/within 604800 seconds \(7 days\)/u),
      });
    }

    expect(getSignedUrlMock).not.toHaveBeenCalled();
    expect(generateSignedPostPolicyV4Mock).not.toHaveBeenCalled();
    // Exactly 7 days is still signed.
    await files.url("a.txt", { expiresIn: 604_800 });
    expect(getSignedUrlMock).toHaveBeenCalledTimes(1);
  });

  test("a defaultUrlExpiresIn V4 can't sign is refused at construction", () => {
    for (const defaultUrlExpiresIn of [604_801, 0, -5, 1.5, Number.NaN]) {
      expect(() => gcs({ bucket: "uploads", defaultUrlExpiresIn })).toThrow(
        expect.objectContaining({
          code: "Invalid",
          message: expect.stringContaining(`expiresIn ${defaultUrlExpiresIn}`),
        })
      );
    }

    expect(gcs({ bucket: "uploads", defaultUrlExpiresIn: 604_800 }).name).toBe(
      "gcs"
    );
  });

  test("capabilities declare the rest of the GCS surface", () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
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

  test("capabilities report publicUrl when publicBaseUrl is set", () => {
    const files = new Files({
      adapter: gcs({
        bucket: "uploads",
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    expect(files.capabilities.publicUrl).toBe(true);
    expect(files.capabilities.signedUrl.supported).toBe(true);
  });

  describe("error mapping", () => {
    test("404 maps to NotFound", () => {
      const err = mapGCSError(Object.assign(new Error("nope"), { code: 404 }));
      expect(err.code).toBe("NotFound");
      expect(err.message).toBe("nope");
    });

    test("403 maps to Unauthorized", () => {
      const err = mapGCSError(
        Object.assign(new Error("denied"), { code: 403 })
      );

      expect(err.code).toBe("Unauthorized");
    });

    test("401 maps to Unauthorized", () => {
      const err = mapGCSError(Object.assign(new Error("auth"), { code: 401 }));
      expect(err.code).toBe("Unauthorized");
    });

    test("409 maps to Conflict", () => {
      const err = mapGCSError(
        Object.assign(new Error("conflict"), { code: 409 })
      );

      expect(err.code).toBe("Conflict");
    });

    test("412 maps to Conflict (precondition failed)", () => {
      const err = mapGCSError(
        Object.assign(new Error("precondition"), { code: 412 })
      );

      expect(err.code).toBe("Conflict");
    });

    test("500 maps to Provider", () => {
      const err = mapGCSError(Object.assign(new Error("oops"), { code: 500 }));
      expect(err.code).toBe("Provider");
    });

    test("non-numeric code falls through to Provider with the underlying message", () => {
      const err = mapGCSError(
        Object.assign(new Error("boom"), { code: "ENOTFOUND" })
      );

      expect(err.code).toBe("Provider");
      expect(err.message).toBe("boom");
    });

    test("status field is honored when code is missing", () => {
      const err = mapGCSError(
        Object.assign(new Error("missing"), { status: 404 })
      );

      expect(err.code).toBe("NotFound");
    });

    test("download error is wrapped as FilesError", async () => {
      downloadMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("not here"), { code: 404 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.download("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("upload error is wrapped as FilesError", async () => {
      createWriteStreamMock.mockImplementationOnce(() => {
        const stream = new PassThrough();
        queueMicrotask(() =>
          stream.destroy(Object.assign(new Error("denied"), { code: 403 }))
        );

        return stream;
      });
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.upload("a.txt", "x");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("an existing FilesError passes through unchanged (preserves code + cause)", () => {
      // Adapters call mapGCSError on whatever they catch, including a
      // FilesError that an inner helper already produced. Re-wrapping
      // would lose the original code/cause and double-prefix the message.
      const original = new FilesError("Conflict", "already there", {
        original: true,
      });

      const out = mapGCSError(original);
      expect(out).toBe(original);
      expect(out.code).toBe("Conflict");
      expect(out.cause).toEqual({ original: true });
    });

    test("copy error is wrapped as FilesError", async () => {
      copyMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("nope"), { code: 404 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.copy("a.txt", "b.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("deleting a missing object succeeds, but not in a missing bucket", async () => {
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
      deleteMock.mockImplementationOnce(
        missing("No such object: uploads/a.txt")
      );
      await files.delete("a.txt");
      deleteMock.mockImplementationOnce(
        missing("The specified bucket does not exist.")
      );
      await expect(files.delete("a.txt")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    test("delete error is wrapped as FilesError", async () => {
      deleteMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.delete("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("head error is wrapped as FilesError", async () => {
      getMetadataMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("missing"), { code: 404 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.head("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("list error is wrapped as FilesError", async () => {
      getFilesMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("boom"), { code: 500 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.list();
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Provider");
      }
    });

    test("url() signing error is wrapped as FilesError", async () => {
      getSignedUrlMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
      await expect(files.url("a.txt")).rejects.toMatchObject({
        code: "Unauthorized",
      });
    });

    test("signedUploadUrl PUT error is wrapped as FilesError", async () => {
      getSignedUrlMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { code: 403 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.signedUploadUrl("a.txt", { expiresIn: 60 });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("signedUploadUrl POST error is wrapped as FilesError", async () => {
      generateSignedPostPolicyV4Mock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("oops"), { code: 500 }))
      );
      const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

      try {
        await files.signedUploadUrl("a.txt", {
          expiresIn: 60,
          maxSize: 1000,
        });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Provider");
      }
    });
  });

  describe("body normalization", () => {
    test("upload of an ArrayBuffer surfaces the buffer's byteLength", async () => {
      const adapter = gcs({ bucket: "uploads" });
      const ab = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
      const result = await adapter.upload("a.bin", ab);
      expect(result.size).toBe(8);
      expect(result.contentType).toBe("application/octet-stream");
      expect(Buffer.concat(writtenChunks).byteLength).toBe(8);
    });

    test("upload of an ArrayBufferView (DataView) surfaces the view's byteLength", async () => {
      const adapter = gcs({ bucket: "uploads" });
      // 16-byte buffer with a 10-byte DataView starting at offset 4 — the
      // adapter must respect byteOffset + byteLength, not the underlying
      // buffer's full size, otherwise we'd over-read into adjacent bytes.
      const view = new DataView(new ArrayBuffer(16), 4, 10);
      const result = await adapter.upload("v.bin", view);
      expect(result.size).toBe(10);
      expect(Buffer.concat(writtenChunks).byteLength).toBe(10);
    });

    test("upload of a Blob preserves the blob's contentType when the caller doesn't override it", async () => {
      const adapter = gcs({ bucket: "uploads" });

      const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], {
        type: "image/jpeg",
      });

      const result = await adapter.upload("photo.jpg", blob);
      expect(result.size).toBe(3);
      expect(result.contentType).toBe("image/jpeg");
      expect(lastWriteOpts().contentType).toBe("image/jpeg");
    });

    test("upload of a Blob lets the explicit contentType override the blob's type", async () => {
      const adapter = gcs({ bucket: "uploads" });
      const blob = new Blob(["hello"], { type: "text/plain" });

      const result = await adapter.upload("a.bin", blob, {
        contentType: "application/octet-stream",
      });

      expect(result.contentType).toBe("application/octet-stream");
    });
  });
});

const metaJson = () =>
  Response.json({
    contentType: "application/octet-stream",
    etag: "final-etag",
    size: "12",
    updated: STABLE_UPDATED,
  });

describe("gcs resumable uploads", () => {
  const CHUNK = 256 * 1024;
  let restoreFetch: () => void;

  const installFetch = (
    handler: (url: string, init: RequestInit) => Response
  ): void => {
    const original = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = original;
    };

    globalThis.fetch = ((url: string, init: RequestInit = {}) =>
      Promise.resolve(handler(url, init))) as unknown as typeof fetch;
  };

  afterEach(() => {
    restoreFetch?.();
  });

  test("fresh upload streams chunks and finalizes", async () => {
    const ranges: string[] = [];
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      ranges.push(range);

      // Final chunk carries a concrete total; interim chunks end in `/*`.
      return range.endsWith("/*")
        ? new Response(null, {
            headers: { Range: `bytes=0-${CHUNK - 1}` },
            status: 308,
          })
        : metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const control = new UploadControl();

    const result = await files.upload("big.bin", new Uint8Array(CHUNK + 12), {
      control,
      multipart: { partSize: CHUNK },
    });

    expect(result.etag).toBe("final-etag");
    expect(control.status).toBe("completed");
    expect(createResumableUploadMock).toHaveBeenCalledTimes(1);
    expect(ranges[0]).toBe(`bytes 0-${CHUNK - 1}/*`);
    expect(control.session?.provider).toBe("gcs");
  });

  test("resume probes the session offset, then sends the rest", async () => {
    const sent: string[] = [];
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      if (range === "bytes */*") {
        // Status probe — server already has the first chunk.
        return new Response(null, {
          headers: { Range: `bytes=0-${CHUNK - 1}` },
          status: 308,
        });
      }

      sent.push(range);

      return metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "big.bin",
      provider: "gcs",
      uri: "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
    };

    const result = await files.upload("big.bin", new Uint8Array(CHUNK + 12), {
      control: UploadControl.from(token),
      multipart: { partSize: CHUNK },
    });

    expect(result.etag).toBe("final-etag");
    expect(createResumableUploadMock).not.toHaveBeenCalled();
    // Only the trailing 12 bytes are re-sent.
    expect(sent).toEqual([`bytes ${CHUNK}-${CHUNK + 11}/${CHUNK + 12}`]);
  });

  test("resuming an already-complete session finalizes without sending", async () => {
    installFetch(() => metaJson());
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "done.bin",
      provider: "gcs",
      uri: "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
    };

    const result = await files.upload("done.bin", new Uint8Array(CHUNK + 12), {
      control: UploadControl.from(token),
      multipart: { partSize: CHUNK },
    });

    expect(result.size).toBe(12);
  });

  test("an empty body finalizes via a zero-length range", async () => {
    let lastRange = "";
    installFetch((_url, init) => {
      lastRange =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      return metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await files.upload("empty.bin", "", { control: new UploadControl() });
    expect(lastRange).toBe("bytes */0");
  });

  test("abort discards the session via DELETE", async () => {
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      const range = (init.headers as Record<string, string> | undefined)?.[
        "Content-Range"
      ];

      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }

      return range?.endsWith("/*")
        ? new Response(null, {
            headers: { Range: `bytes=0-${CHUNK - 1}` },
            status: 308,
          })
        : metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab.bin", new Uint8Array(CHUNK * 2 + 5), {
      control,
      multipart: { partSize: CHUNK },
      onProgress: ({ loaded }) => {
        if (loaded >= CHUNK && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(methods).toContain("DELETE");
    expect(control.status).toBe("aborted");
  });

  test("a failed createResumableUpload is wrapped", async () => {
    createResumableUploadMock.mockImplementationOnce(() =>
      Promise.reject(new Error("session boom"))
    );
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(
      files.upload("x.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a non-308 chunk response throws", async () => {
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      return range.endsWith("/*")
        ? new Response(null, { status: 500 })
        : metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(
      files.upload("x.bin", new Uint8Array(CHUNK + 12), {
        control: new UploadControl(),
        multipart: { partSize: CHUNK },
        retries: 0,
      })
    ).rejects.toThrow(/chunk upload failed/u);
  });

  test("a failed final chunk throws", async () => {
    installFetch(() => new Response(null, { status: 503 }));
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });
    await expect(
      files.upload("x.bin", "hi", { control: new UploadControl(), retries: 0 })
    ).rejects.toThrow(/upload failed/u);
  });

  test("a non-308 resume probe throws", async () => {
    installFetch(() => new Response(null, { status: 410 }));
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "x.bin",
      provider: "gcs",
      uri: "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(CHUNK + 12), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
        retries: 0,
      })
    ).rejects.toThrow(/status check failed/u);
  });

  test("a session token with an empty uri is rejected", async () => {
    installFetch(() => metaJson());
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "x.bin",
      provider: "gcs",
      uri: "",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(12), {
        control: UploadControl.from(token),
        retries: 0,
      })
    ).rejects.toThrow(/absolute URL/u);
  });

  test("a session token with an untrusted uri is rejected", async () => {
    installFetch(() => metaJson());
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "x.bin",
      provider: "gcs",
      uri: "https://attacker.example/upload",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(12), {
        control: UploadControl.from(token),
        retries: 0,
      })
    ).rejects.toThrow(/not trusted/u);
  });

  test("resuming a session that already has every byte but no finalize throws", async () => {
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      // Probe reports the whole 12 bytes are present, so no chunk is sent and
      // the session was never finalized.
      return range === "bytes */*"
        ? new Response(null, { headers: { Range: "bytes=0-11" }, status: 308 })
        : metaJson();
    });
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "x.bin",
      provider: "gcs",
      uri: "https://storage.googleapis.com/upload/storage/v1/b/uploads/o?upload_id=uri1",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(12), {
        control: UploadControl.from(token),
        retries: 0,
      })
    ).rejects.toThrow(/did not finalize/u);
  });

  test("resuming a non-gcs token throws", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token = {
      bucket: "uploads",
      key: "x.bin",
      partSize: 1,
      provider: "s3",
      uploadId: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a s3/u),
    });
  });

  test("resuming a mismatched bucket/key throws", async () => {
    const files = new Files({ adapter: gcs({ bucket: "uploads" }) });

    const token: ResumableUploadSession = {
      bucket: "uploads",
      key: "other.bin",
      provider: "gcs",
      uri: "u",
    };

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });
});
