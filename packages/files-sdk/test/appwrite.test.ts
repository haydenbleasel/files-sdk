import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";

const ENDPOINT = "https://cloud.appwrite.io/v1";
const PROJECT_ID = "proj123";
const BUCKET = "uploads";

// `file` is the real `InputFile`: Appwrite reports back the size it was sent.
const createFileMock = mock(
  async ({ file }: { file: { size: () => Promise<number> } }) => ({
    $id: "file-id-123",
    mimeType: "text/plain",
    sizeOriginal: await file.size(),
  })
);

const getFileViewMock = mock(() =>
  Promise.resolve(new TextEncoder().encode("hello").buffer)
);

// What node-appwrite makes of a response labelled `application/json`, as
// `/download` labels a JSON file, even when it was asked for bytes.
const parsedJson = () => Promise.resolve([1, 2, 300] as never);

const getFileMock = mock(() =>
  Promise.resolve({
    $id: "file-id-123",
    mimeType: "text/plain",
    sizeOriginal: 5,
  })
);

const deleteFileMock = mock(() => Promise.resolve({}));

const listFilesMock = mock(() =>
  Promise.resolve({
    files: [
      {
        $id: "file-1",
        mimeType: "text/plain",
        sizeOriginal: 5,
      },
      {
        $id: "file-2",
        mimeType: "image/png",
        sizeOriginal: 1024,
      },
    ],
    total: 2,
  })
);

/* eslint-disable max-classes-per-file */
class MockAppwriteExceptionError extends Error {
  code: number;
  constructor(message: string, code: number) {
    super(message);
    this.code = code;
    this.name = "MockAppwriteExceptionError";
  }
}

class MockClient {
  config = { endpoint: ENDPOINT, project: PROJECT_ID };
  setEndpoint() {
    return this;
  }
  setKey() {
    return this;
  }
  setProject() {
    return this;
  }
}

class MockStorage {
  client?: MockClient;
  createFile = createFileMock;
  deleteFile = deleteFileMock;
  getFile = getFileMock;
  getFileDownload = parsedJson;
  getFileView = getFileViewMock;
  listFiles = listFilesMock;
  constructor(client?: MockClient) {
    this.client = client;
  }
}

const MockQuery = {
  cursorAfter: (id: string) => `cursorAfter("${id}")`,
  limit: (n: number) => `limit(${n})`,
  startsWith: (attr: string, value: string) =>
    `startsWith("${attr}", "${value}")`,
};

mock.module("node-appwrite", () => ({
  AppwriteException: MockAppwriteExceptionError,
  Client: MockClient,
  Query: MockQuery,
  Storage: MockStorage,
}));

const { AppwriteException, Client, Storage } = await import("node-appwrite");
const { appwrite, mapAppwriteError } = await import("../src/appwrite/index.js");

describe("appwrite adapter", () => {
  beforeEach(() => {
    createFileMock.mockClear();
    getFileViewMock.mockClear();
    getFileMock.mockClear();
    deleteFileMock.mockClear();
    listFilesMock.mockClear();

    delete process.env.APPWRITE_ENDPOINT;
    delete process.env.APPWRITE_PROJECT_ID;
    delete process.env.APPWRITE_API_KEY;
  });

  test("construction > missing projectId throws", () => {
    expect(
      () =>
        new Files({
          adapter: appwrite({
            bucket: BUCKET,
          }),
        })
    ).toThrow("Appwrite adapter requires a projectId or an existing client");
    expect(() => appwrite({ bucket: BUCKET })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("construction > initializes with env vars", () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    expect(files.adapter.name).toBe("appwrite");
  });

  test("upload > returns metadata", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const result = await files.upload("test-file", "hello");
    expect(createFileMock).toHaveBeenCalled();
    expect(result.key).toBe("file-id-123");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
  });

  test("download > fetches the file and creates StoredFile", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const file = await files.download("file-id-123");
    expect(getFileMock).toHaveBeenCalled();
    expect(getFileViewMock).toHaveBeenCalled();
    expect(file.key).toBe("file-id-123");
    expect(file.size).toBe(5);
    const text = await file.text();
    expect(text).toBe("hello");
  });

  test("download and copy > a JSON file keeps its bytes", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    const json = "[1, 2, 300]";
    const bytes = () => new Blob([json]).arrayBuffer();

    getFileViewMock.mockImplementationOnce(bytes);
    const file = await files.download("data.json");

    expect(await file.text()).toBe(json);

    getFileViewMock.mockImplementationOnce(bytes);
    await files.copy("data.json", "copy.json");

    const [[created]] = createFileMock.mock.calls.slice(-1) as unknown as [
      [{ file: { size: () => Promise<number> } }],
    ];

    expect(await created.file.size()).toBe(json.length);
  });

  test("download and move > refuse a body node-appwrite parsed", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
      retries: 0,
    });

    const refusal = {
      code: "Provider",
      message: expect.stringMatching(/labelled as JSON/u),
    };

    getFileViewMock.mockImplementationOnce(parsedJson);
    await expect(files.download("data.json")).rejects.toMatchObject(refusal);

    getFileViewMock.mockImplementationOnce(parsedJson);
    await expect(files.move("data.json", "new.json")).rejects.toMatchObject(
      refusal
    );
    expect(createFileMock).not.toHaveBeenCalled();
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("delete > delegates to deleteFile", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await files.delete("file-id-123");
    expect(deleteFileMock).toHaveBeenCalledWith({
      bucketId: BUCKET,
      fileId: "file-id-123",
    });
  });

  test("list > maps files to FileInfo items", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const { items, cursor } = await files.list();
    expect(listFilesMock).toHaveBeenCalled();
    expect(items.length).toBe(2);
    expect(items.at(0)?.key).toBe("file-1");
    // limit defaults to 100, length is 2.
    expect(cursor).toBeUndefined();
  });

  test("url > throws when not public", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(files.url("file-123")).rejects.toThrow(
      /appwrite: url\(\) is not supported/u
    );
  });

  test("url > returns configured URL when public", async () => {
    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    const url = await files.url("file-123");
    expect(url).toBe(
      `${ENDPOINT}/storage/buckets/${BUCKET}/files/file-123/view?project=${PROJECT_ID}`
    );
  });

  test("url > refuses an explicit expiresIn even when public", async () => {
    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    await expect(
      files.url("file-123", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("expiresIn"),
    });
  });

  test("url > a bare attachment disposition uses the download endpoint", async () => {
    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    const url = await files.url("file-123", {
      responseContentDisposition: " Attachment ",
    });

    expect(url).toBe(
      `${ENDPOINT}/storage/buckets/${BUCKET}/files/file-123/download?project=${PROJECT_ID}`
    );
  });

  test("url > rejects a disposition Appwrite can't honor", async () => {
    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    await expect(
      files.url("file-123", {
        responseContentDisposition: 'attachment; filename="report.pdf"',
      })
    ).rejects.toThrow(/responseContentDisposition/u);
    await expect(
      files.url("file-123", { responseContentDisposition: "inline" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/responseContentDisposition/u),
    });
    await expectDispositionRefusal(
      files.url("file-123", { responseContentDisposition: "inline" })
    );
  });

  test("capabilities > declares no signing and no server-side copy", () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const { capabilities } = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    expect(capabilities).toMatchObject({
      cacheControl: false,
      delimiter: false,
      metadata: false,
      publicUrl: false,
      rangeRead: false,
      serverSideCopy: false,
      signedUpload: { contentType: false, maxSize: false, supported: false },
      signedUrl: { disposition: false, expiry: "none", supported: false },
      uploadProgress: false,
    });
  });

  test("capabilities > publicUrl follows public: true when a URL can be built", () => {
    const publicFiles = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    expect(publicFiles.capabilities.publicUrl).toBe(true);
    expect(publicFiles.capabilities.signedUrl.supported).toBe(false);

    // A bare client with no endpoint/projectId can't build a URL even when
    // the bucket is public, so `url()` throws and no permanent link exists.
    const bareClient = { config: { project: "" } } as unknown as InstanceType<
      typeof Client
    >;

    const bare = appwrite({ bucket: BUCKET, client: bareClient, public: true });
    expect(new Files({ adapter: bare }).capabilities.publicUrl).toBe(false);
  });

  test("signedUploadUrl > throws unsupported", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(
      files.signedUploadUrl("file-123", {
        contentType: "text/plain",
        expiresIn: 3600,
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(
        /appwrite: signedUploadUrl is not supported/u
      ),
    });
  });

  test("error mapping > 404 maps to NotFound", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("Not Found", 404));

    try {
      await files.head("missing");
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("error mapping > 401 maps to Unauthorized", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("No auth", 401));

    try {
      await files.head("file");
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("error mapping > 403 maps to Unauthorized", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("Forbidden", 403));

    try {
      await files.head("file");
      expect.unreachable();
    } catch (error: unknown) {
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("error mapping > 409 maps to Conflict", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    // An existing ID is replaced (delete + create); a 409 that survives the
    // replace (a concurrent writer recreated it) surfaces as Conflict.
    createFileMock
      .mockRejectedValueOnce(new AppwriteException("Already exists", 409))
      .mockRejectedValueOnce(new AppwriteException("Already exists", 409));

    try {
      await files.upload("file", "data");
      expect.unreachable();
    } catch (error: unknown) {
      expect((error as FilesError).code).toBe("Conflict");
    }
  });

  test("upload > overwrites an existing file ID (delete + create)", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    createFileMock.mockRejectedValueOnce(
      new AppwriteException("Already exists", 409)
    );
    const result = await files.upload("existing", "hello");
    expect(result.size).toBe(5);
    expect(deleteFileMock).toHaveBeenCalledWith({
      bucketId: BUCKET,
      fileId: "existing",
    });
    expect(createFileMock).toHaveBeenCalledTimes(2);
  });

  test("upload > still creates when the existing file vanished before the delete", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    createFileMock.mockRejectedValueOnce(
      new AppwriteException("Already exists", 409)
    );
    deleteFileMock.mockRejectedValueOnce(
      new AppwriteException("Not found", 404)
    );
    const result = await files.upload("existing", "hello");
    expect(result.size).toBe(5);
    expect(createFileMock).toHaveBeenCalledTimes(2);
  });

  test("upload > surfaces a failed delete of the existing file", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    createFileMock.mockRejectedValueOnce(
      new AppwriteException("Already exists", 409)
    );
    deleteFileMock.mockRejectedValueOnce(
      new AppwriteException("Forbidden", 403)
    );
    await expect(files.upload("existing", "hello")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    expect(createFileMock).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["is still unfinished", 1, 24_117_248],
    ["was completed by the new bytes", 5, 24_117_248],
    ["had the same size", 1, 5],
  ])(
    "upload > replaces an old partial upload that %s",
    async (_label, chunksUploaded, sizeOriginal) => {
      process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
      const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
      createFileMock.mockResolvedValueOnce({
        $id: "report",
        chunksTotal: 5,
        chunksUploaded,
        mimeType: "",
        sizeOriginal,
      } as never);

      const result = await files.upload("report", "small");

      expect(result.size).toBe(5);
      expect(deleteFileMock).toHaveBeenCalledWith({
        bucketId: BUCKET,
        fileId: "report",
      });
      expect(createFileMock).toHaveBeenCalledTimes(2);
    }
  );

  test("upload > fails when a second upload keeps joining the same file", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });

    const joined = {
      $id: "report",
      chunksTotal: 5,
      chunksUploaded: 1,
      mimeType: "",
      sizeOriginal: 24_117_248,
    } as never;

    createFileMock.mockResolvedValueOnce(joined).mockResolvedValueOnce(joined);

    await expect(files.upload("report", "small")).rejects.toMatchObject({
      code: "Conflict",
      message: expect.stringMatching(/running at the same time/u),
    });
    expect(createFileMock).toHaveBeenCalledTimes(2);
  });

  test("upload > a different 409 is not treated as an existing file", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    createFileMock.mockRejectedValueOnce(
      Object.assign(new AppwriteException("Other conflict", 409), {
        type: "some_other_conflict",
      })
    );
    await expect(files.upload("existing", "hello")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("error mapping > unknown status falls back to Provider", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("Boom", 500));

    try {
      await files.head("file");
      expect.unreachable();
    } catch (error: unknown) {
      expect((error as FilesError).code).toBe("Provider");
    }
  });

  test("mapAppwriteError > passes through existing FilesError", () => {
    const original = new FilesError("NotFound", "already mapped", null);
    expect(mapAppwriteError(original)).toBe(original);
  });

  test("mapAppwriteError > non-AppwriteException becomes Provider", () => {
    const mapped = mapAppwriteError(new Error("plain"));
    expect(mapped).toBeInstanceOf(FilesError);
    expect(mapped.code).toBe("Provider");
    expect(mapped.message).toBe("Appwrite error");
  });

  test("mapAppwriteError > AppwriteException without message uses default", () => {
    const exception = new AppwriteException("", 404);
    exception.message = "";
    const mapped = mapAppwriteError(exception);
    expect(mapped.code).toBe("NotFound");
  });

  test("construction > accepts an existing Client instance", () => {
    const client = new Client();

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET, client }),
    });

    expect(files.adapter.name).toBe("appwrite");
  });

  test("construction > accepts an existing Storage instance", () => {
    const client = new Client();
    const storage = new Storage(client);

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET, client: storage }),
    });

    expect(files.adapter.name).toBe("appwrite");
  });

  test("construction > Storage instance allows public url derivation", async () => {
    const client = new Client();
    const storage = new Storage(client);

    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        client: storage,
        public: true,
      }),
    });

    const url = await files.url("file-123");
    expect(url).toBe(
      `${ENDPOINT}/storage/buckets/${BUCKET}/files/file-123/view?project=${PROJECT_ID}`
    );
  });

  test("construction > falls back to NEXT_PUBLIC_APPWRITE_* env vars", () => {
    process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID = "next-project";
    process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT = "https://next.example/v1";

    try {
      const files = new Files({
        adapter: appwrite({ bucket: BUCKET }),
      });

      expect(files.adapter.name).toBe("appwrite");
    } finally {
      delete process.env.NEXT_PUBLIC_APPWRITE_PROJECT_ID;
      delete process.env.NEXT_PUBLIC_APPWRITE_ENDPOINT;
    }
  });

  test("construction > uses APPWRITE_KEY fallback", () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    process.env.APPWRITE_KEY = "fallback-key";

    try {
      const files = new Files({
        adapter: appwrite({ bucket: BUCKET }),
      });

      expect(files.adapter.name).toBe("appwrite");
    } finally {
      delete process.env.APPWRITE_KEY;
    }
  });

  test("upload > Uint8Array body", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const result = await files.upload("k", new Uint8Array([1, 2, 3]));
    expect(createFileMock).toHaveBeenCalled();
    expect(result.key).toBe("file-id-123");
  });

  test("upload > ArrayBuffer body", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const buf = new Uint8Array([4, 5, 6]).buffer;
    const result = await files.upload("k", buf);
    expect(result.key).toBe("file-id-123");
  });

  test("upload > ArrayBufferView body", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const view = new DataView(new Uint8Array([7, 8, 9]).buffer);
    const result = await files.upload("k", view);
    expect(result.key).toBe("file-id-123");
  });

  test("upload > Blob body", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const blob = new Blob(["abc"], { type: "text/plain" });
    const result = await files.upload("k", blob);
    expect(result.key).toBe("file-id-123");
  });

  test("upload > ReadableStream body", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });

    const result = await files.upload("k", stream);
    expect(result.key).toBe("file-id-123");
  });

  test("upload > unsupported body type throws Invalid error", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    try {
      await files.upload("k", { not: "a body" } as unknown as string);
      expect.unreachable();
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Invalid");
      expect((error as FilesError).message).toContain("Unsupported body type");
    }
  });

  test("upload > surfaces SDK errors via mapAppwriteError", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    createFileMock.mockRejectedValueOnce(new AppwriteException("nope", 404));
    await expect(files.upload("k", "data")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("download > surfaces SDK errors", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("nope", 404));
    await expect(files.download("missing")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("delete > surfaces SDK errors", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    deleteFileMock.mockRejectedValueOnce(new AppwriteException("nope", 404));
    await expect(files.delete("missing")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("head > returns metadata only, without downloading", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const file = await files.head("file-id-123");
    expect(file.key).toBe("file-id-123");
    expect(file.size).toBe(5);
    expect(file).not.toHaveProperty("text");
    expect(getFileViewMock).not.toHaveBeenCalled();
  });

  test("exists > returns true when file exists", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(files.exists("file-id-123")).resolves.toBe(true);
  });

  test("exists > returns false on 404", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("missing", 404));
    await expect(files.exists("missing")).resolves.toBe(false);
  });

  test("exists > rethrows non-NotFound errors", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileMock.mockRejectedValueOnce(new AppwriteException("forbidden", 403));
    await expect(files.exists("forbidden")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("copy > downloads source then re-uploads to destination", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await files.copy("source", "destination");
    expect(getFileViewMock).toHaveBeenCalledWith({
      bucketId: BUCKET,
      fileId: "source",
    });
    expect(createFileMock).toHaveBeenLastCalledWith(
      expect.objectContaining({ bucketId: BUCKET, fileId: "destination" })
    );
  });

  test("copy > overwrites an existing destination", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;
    const files = new Files({ adapter: appwrite({ bucket: BUCKET }) });
    createFileMock.mockRejectedValueOnce(
      new AppwriteException("Already exists", 409)
    );
    await files.copy("source", "destination");
    expect(deleteFileMock).toHaveBeenCalledWith({
      bucketId: BUCKET,
      fileId: "destination",
    });
    expect(createFileMock).toHaveBeenCalledTimes(2);
  });

  test("copy > surfaces SDK errors", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    getFileViewMock.mockRejectedValueOnce(
      new AppwriteException("missing source", 404)
    );
    await expect(files.copy("missing", "dest")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("list > walks a thousand files without repeated small pages or totals", async () => {
    const records = Array.from({ length: 1001 }, (_, index) => ({
      $id: `list-${index}`,
      mimeType: "text/plain",
      sizeOriginal: index,
    }));

    const page = (params: { queries: string[] }) => {
      const limit = Number(
        params.queries.join(" ").match(/limit\((?<limit>\d+)\)/u)?.groups?.limit
      );

      const cursor = params.queries
        .join(" ")
        .match(/cursorAfter\("(?<cursor>[^"]+)"\)/u)?.groups?.cursor;

      const offset = cursor
        ? records.findIndex((file) => file.$id === cursor) + 1
        : 0;

      return Promise.resolve({
        files: records.slice(offset, offset + limit),
        total: 0,
      });
    };

    const original = listFilesMock.getMockImplementation();

    if (!original) {
      throw new Error("Missing default listing fixture");
    }

    listFilesMock.mockImplementation(page as never);

    try {
      const files = new Files({
        adapter: appwrite({ bucket: BUCKET, projectId: PROJECT_ID }),
      });

      const found = [];

      for await (const file of files.listAll({ prefix: "list-" })) {
        found.push(file);
      }

      expect(found.map((file) => file.key)).toEqual(
        records.map((file) => file.$id)
      );
      expect(found.map((file) => file.size)).toEqual(
        records.map((file) => file.sizeOriginal)
      );
      expect(listFilesMock).toHaveBeenCalledTimes(2);
      expect(listFilesMock).toHaveBeenLastCalledWith(
        expect.objectContaining({ total: false })
      );
    } finally {
      listFilesMock.mockImplementation(original);
    }
  });

  test("list > returns next cursor when page fills the limit", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    listFilesMock.mockResolvedValueOnce({
      files: [
        { $id: "a", mimeType: "text/plain", sizeOriginal: 1 },
        { $id: "b", mimeType: "text/plain", sizeOriginal: 1 },
      ],
      total: 2,
    } as never);
    const { items, cursor } = await files.list({ limit: 2 });
    expect(items).toHaveLength(2);
    expect(cursor).toBe("b");
  });

  test("list > forwards prefix as startsWith($id) query", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await files.list({ prefix: "user-123/" });
    expect(listFilesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bucketId: BUCKET,
        queries: expect.arrayContaining(['startsWith("$id", "user-123/")']),
      })
    );
  });

  test("upload > rejects cacheControl with Unsupported error", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(
      files.upload("k", "data", { cacheControl: "max-age=60" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("`cacheControl` is not supported"),
    });
    expect(createFileMock).not.toHaveBeenCalled();
  });

  test("upload > rejects non-empty metadata with Unsupported error", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(
      files.upload("k", "data", { metadata: { owner: "alice" } })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("`metadata` is not supported"),
    });
    expect(createFileMock).not.toHaveBeenCalled();
  });

  test("upload > accepts empty metadata object", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const result = await files.upload("k", "data", { metadata: {} });
    expect(result.key).toBe("file-id-123");
  });

  test("upload > rejects invalid Appwrite key", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await expect(files.upload("has/slash", "data")).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("not a valid Appwrite file ID"),
    });
    expect(createFileMock).not.toHaveBeenCalled();
  });

  test("every key-taking method rejects invalid Appwrite keys before the API call", async () => {
    // node-appwrite leaves `.` unencoded, so `..` / `.` would resolve as dot
    // segments in `new URL()` and address the bucket itself (DELETE
    // /storage/buckets/{bucketId}) instead of a file.
    const files = new Files({
      adapter: appwrite({
        bucket: BUCKET,
        endpoint: ENDPOINT,
        projectId: PROJECT_ID,
        public: true,
      }),
    });

    const invalid = expect.objectContaining({
      code: "Invalid",
      message: expect.stringContaining("not a valid Appwrite file ID"),
      // Deterministic: `retries` must not re-send it.
      permanent: true,
    });

    for (const key of ["..", ".", "a/../b"]) {
      // eslint-disable-next-line no-await-in-loop -- each key's rejections are asserted in turn
      await expect(files.delete(key)).rejects.toEqual(invalid);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.download(key)).rejects.toEqual(invalid);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.head(key)).rejects.toEqual(invalid);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.exists(key)).rejects.toEqual(invalid);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.url(key)).rejects.toEqual(invalid);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.copy(key, "dest")).rejects.toEqual(invalid);
    }

    expect(deleteFileMock).not.toHaveBeenCalled();
    expect(getFileMock).not.toHaveBeenCalled();
    expect(getFileViewMock).not.toHaveBeenCalled();
  });

  test("list > forwards cursor query when provided", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    await files.list({ cursor: "after-id", limit: 10 });
    expect(listFilesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bucketId: BUCKET,
        queries: expect.arrayContaining([
          "limit(10)",
          'cursorAfter("after-id")',
        ]),
      })
    );
  });

  test("list > paginates through a prefix using cursor + prefix together", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    listFilesMock.mockResolvedValueOnce({
      files: [
        { $id: "user-123/a", mimeType: "text/plain", sizeOriginal: 1 },
        { $id: "user-123/b", mimeType: "text/plain", sizeOriginal: 1 },
      ],
      total: 2,
    } as never);
    const first = await files.list({ limit: 2, prefix: "user-123/" });
    expect(first.cursor).toBe("user-123/b");

    listFilesMock.mockResolvedValueOnce({
      files: [{ $id: "user-123/c", mimeType: "text/plain", sizeOriginal: 1 }],
      total: 1,
    } as never);

    const second = await files.list({
      cursor: first.cursor,
      limit: 2,
      prefix: "user-123/",
    });

    expect(second.items).toHaveLength(1);
    expect(second.cursor).toBeUndefined();
    expect(listFilesMock).toHaveBeenLastCalledWith(
      expect.objectContaining({
        bucketId: BUCKET,
        queries: expect.arrayContaining([
          "limit(2)",
          'startsWith("$id", "user-123/")',
          'cursorAfter("user-123/b")',
        ]),
      })
    );
  });

  test("list > items are metadata only, without downloading", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    const { items } = await files.list();
    expect(items[0]).not.toHaveProperty("text");
    expect(getFileViewMock).not.toHaveBeenCalled();
  });

  test("list > surfaces SDK errors", async () => {
    process.env.APPWRITE_PROJECT_ID = PROJECT_ID;

    const files = new Files({
      adapter: appwrite({ bucket: BUCKET }),
    });

    listFilesMock.mockRejectedValueOnce(new AppwriteException("denied", 403));
    await expect(files.list()).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("url > rejects when public bucket is missing endpoint/projectId", async () => {
    // Pass a bare client with empty config so endpoint/projectId stay undefined.
    const bareClient = { config: { project: "" } } as unknown as InstanceType<
      typeof Client
    >;

    const bareAdapter = appwrite({
      bucket: BUCKET,
      client: bareClient,
      public: true,
    });

    await expect(bareAdapter.url("k")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("missing endpoint or projectId"),
    });
  });
});

/**
 * Appwrite's create endpoint, which counts chunks per file ID: only a complete
 * file answers 409, and an unfinished one keeps the size and chunk count of
 * the upload that began it, whatever a later chunk says.
 */
const makeChunkServer = (left?: {
  chunks: number;
  landed: number[];
  size: number;
}) => {
  const old = "old";

  let file = left && {
    chunks: left.chunks,
    parts: new Map(left.landed.map((part) => [part, old])),
    size: left.size,
  };

  return {
    answer: (init: RequestInit): Response => {
      const header = new Headers(init.headers).get("content-range") ?? "";

      const [start = 0, end = 0, size = 0] =
        header.match(/\d+/gu)?.map(Number) ?? [];

      const bytes = end + 1 - start;
      const isLast = end === size - 1;
      file ??= {
        chunks: isLast ? 1 : Math.ceil(size / bytes),
        parts: new Map(),
        size,
      };

      if (file.parts.size === file.chunks) {
        return new Response("exists", { status: 409 });
      }

      file.parts.set(isLast ? file.chunks : start / bytes + 1, "new");

      return Response.json({
        $id: "file-id-123",
        chunksTotal: file.chunks,
        chunksUploaded: file.parts.size,
        mimeType: "application/octet-stream",
        sizeOriginal: file.size,
      });
    },
    parts: () => [...(file?.parts.values() ?? [])],
    remove: () => {
      file = undefined;

      return Promise.resolve({});
    },
  };
};

const appwriteFileJson = (size: number) =>
  Response.json({
    $id: "file-id-123",
    chunksTotal: 1,
    chunksUploaded: 1,
    mimeType: "application/octet-stream",
    sizeOriginal: size,
  });

describe("appwrite resumable uploads (chunked)", () => {
  const FIVE_MIB = 5 * 1024 * 1024;
  const filesUrl = `${ENDPOINT}/storage/buckets/${BUCKET}/files`;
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

  const fileJson = appwriteFileJson;

  const adapter = () =>
    appwrite({
      bucket: BUCKET,
      endpoint: ENDPOINT,
      key: "api-key",
      projectId: PROJECT_ID,
    });

  beforeEach(() => {
    deleteFileMock.mockClear();
  });
  afterEach(() => {
    restoreFetch?.();
  });

  test("fresh upload posts a chunk with Content-Range and completes", async () => {
    const ranges: string[] = [];
    installFetch((url, init) => {
      expect(url).toBe(filesUrl);
      ranges.push(
        (init.headers as Record<string, string>)["Content-Range"] ?? ""
      );

      return fileJson(5);
    });
    const files = new Files({ adapter: adapter() });
    const control = new UploadControl();
    const result = await files.upload("doc", "hello", { control });
    expect(result.key).toBe("file-id-123");
    expect(result.size).toBe(5);
    expect(control.status).toBe("completed");
    expect(control.session?.provider).toBe("appwrite");
    expect(ranges).toEqual(["bytes 0-4/5"]);
  });

  test("resume continues from the token's offset", async () => {
    const ranges: string[] = [];
    const size = FIVE_MIB + 10;
    const server = makeChunkServer({ chunks: 2, landed: [1], size });
    installFetch((_url, init) => {
      ranges.push(
        (init.headers as Record<string, string>)["Content-Range"] ?? ""
      );

      return server.answer(init);
    });
    const files = new Files({ adapter: adapter() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      fileId: "doc",
      key: "doc",
      offset: FIVE_MIB,
      provider: "appwrite",
    };

    const result = await files.upload("doc", new Uint8Array(FIVE_MIB + 10), {
      control: UploadControl.from(token),
    });

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(ranges).toEqual([
      `bytes ${FIVE_MIB}-${FIVE_MIB + 9}/${FIVE_MIB + 10}`,
    ]);
  });

  const leftover = { chunks: 5, landed: [1, 2, 3, 4], size: FIVE_MIB * 4 + 3 };

  test("an upload replaces an unfinished one of another size", async () => {
    const server = makeChunkServer(leftover);
    installFetch((_url, init) => server.answer(init));
    deleteFileMock.mockImplementationOnce(server.remove);
    const files = new Files({ adapter: adapter() });

    const result = await files.upload("doc", new Uint8Array(FIVE_MIB + 10), {
      control: new UploadControl(),
    });

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(server.parts()).toEqual(["new", "new"]);
    expect(deleteFileMock).toHaveBeenCalledTimes(1);
  });

  test("an upload finishes over an unfinished one of the same size", async () => {
    const server = makeChunkServer({ ...leftover, landed: [1, 2] });
    installFetch((_url, init) => server.answer(init));
    const files = new Files({ adapter: adapter() });

    await files.upload("doc", new Uint8Array(leftover.size), {
      control: new UploadControl(),
    });

    expect(server.parts()).toEqual(["new", "new", "new", "new", "new"]);
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test.each([
    ["the partial file was deleted", undefined],
    [
      "a smaller upload replaced it",
      { chunks: 2, landed: [1], size: FIVE_MIB + 1 },
    ],
    ["a new upload of the same size began", { ...leftover, landed: [1] }],
  ])("a resume is refused when %s", async (_label, left) => {
    const server = makeChunkServer(left);
    installFetch((_url, init) => server.answer(init));
    const files = new Files({ adapter: adapter() });

    await expect(
      files.upload("doc", new Uint8Array(leftover.size), {
        control: UploadControl.from({
          contentType: "application/octet-stream",
          fileId: "doc",
          key: "doc",
          offset: FIVE_MIB * 4,
          provider: "appwrite",
        }),
      })
    ).rejects.toMatchObject({
      code: "Conflict",
      message: expect.stringMatching(/sent earlier for "doc" are gone/u),
    });
  });

  test("abort deletes the partial file", async () => {
    // Three chunks; the abort fires once the first has landed.
    const server = makeChunkServer();
    installFetch((_url, init) => server.answer(init));
    // The discard checks the file is still partial before deleting it.
    getFileMock.mockResolvedValueOnce({
      $id: "ab",
      chunksTotal: 3,
      chunksUploaded: 1,
      mimeType: "application/octet-stream",
      sizeOriginal: FIVE_MIB,
    } as never);
    const files = new Files({ adapter: adapter() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab", new Uint8Array(FIVE_MIB * 2 + 5), {
      control,
      onProgress: ({ loaded }) => {
        if (loaded >= FIVE_MIB && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(deleteFileMock).toHaveBeenCalled();
  });

  test("files.abortUpload deletes a persisted partial upload", async () => {
    getFileMock.mockResolvedValueOnce({
      $id: "doc",
      chunksTotal: 3,
      chunksUploaded: 1,
      mimeType: "application/octet-stream",
      sizeOriginal: FIVE_MIB,
    } as never);
    const files = new Files({ adapter: adapter() });
    await files.abortUpload("doc", {
      contentType: "application/octet-stream",
      fileId: "doc",
      key: "doc",
      offset: FIVE_MIB,
      provider: "appwrite",
    });
    expect(deleteFileMock).toHaveBeenCalledWith({
      bucketId: BUCKET,
      fileId: "doc",
    });
  });

  test("files.abortUpload leaves a file whose upload has since completed", async () => {
    // A stale token: every chunk has landed since it was persisted, so the
    // file at that id is a finished object, not a partial to discard.
    getFileMock.mockResolvedValueOnce({
      $id: "doc",
      chunksTotal: 3,
      chunksUploaded: 3,
      mimeType: "application/octet-stream",
      sizeOriginal: FIVE_MIB * 2 + 5,
    } as never);
    const files = new Files({ adapter: adapter() });
    await files.abortUpload("doc", {
      contentType: "application/octet-stream",
      fileId: "doc",
      key: "doc",
      offset: FIVE_MIB,
      provider: "appwrite",
    });
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("a 0-byte upload is created in one request, not an invalid chunk", async () => {
    // The orchestrator sends an empty body as one empty chunk; a chunk POST
    // would carry `Content-Range: bytes 0--1/0`.
    let fetched = false;
    installFetch(() => {
      fetched = true;

      return fileJson(0);
    });
    createFileMock.mockClear();
    createFileMock.mockResolvedValueOnce({
      $id: "empty",
      mimeType: "application/x-empty",
      sizeOriginal: 0,
    });
    const files = new Files({ adapter: adapter() });

    const result = await files.upload("empty", new Uint8Array(), {
      control: new UploadControl(),
    });

    expect(fetched).toBe(false);
    expect(createFileMock).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ key: "empty", size: 0 });
  });

  test("a 0-byte upload maps the create error", async () => {
    installFetch(() => fileJson(0));
    createFileMock.mockRejectedValueOnce(
      new AppwriteException("Unauthorized", 401)
    );
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("empty", new Uint8Array(), {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toMatchObject({ code: "Unauthorized" });
  });

  test("a failed chunk throws", async () => {
    installFetch(() => new Response("nope", { status: 500 }));
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("x", "data", { control: new UploadControl(), retries: 0 })
    ).rejects.toThrow(/chunk upload failed/u);
  });

  test("a redirected chunk is refused, not followed with the API key", async () => {
    // Real `fetch` against two loopback servers: following the 307 would
    // re-send `X-Appwrite-Key` to whatever host it names. node-appwrite
    // refuses redirects on every SDK call (31.1+); the raw chunk request
    // must do the same.
    const leakedKeys: (string | null)[] = [];

    const target = Bun.serve({
      fetch: (req) => {
        leakedKeys.push(req.headers.get("x-appwrite-key"));

        return appwriteFileJson(4);
      },
      port: 0,
    });

    const origin = Bun.serve({
      fetch: () =>
        new Response("moved", {
          headers: { location: `${target.url}v1/storage/buckets/b/files` },
          status: 307,
        }),
      port: 0,
    });

    try {
      const files = new Files({
        adapter: appwrite({
          bucket: BUCKET,
          endpoint: `${origin.url}v1`,
          key: "api-key",
          projectId: PROJECT_ID,
        }),
      });

      await expect(
        files.upload("x", "data", { control: new UploadControl(), retries: 0 })
      ).rejects.toMatchObject({
        code: "Provider",
        message: expect.stringContaining("chunk upload failed (HTTP 307)"),
      });
      expect(leakedKeys).toEqual([]);
    } finally {
      await origin.stop(true);
      await target.stop(true);
    }
  });

  test("a refused chunk is classified by status and not retried", async () => {
    let calls = 0;
    installFetch(() => {
      calls += 1;

      return Response.json(
        { code: 409, message: "exists", type: "storage_file_already_exists" },
        { status: 409 }
      );
    });
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("x", "data", {
        control: new UploadControl(),
        retries: { backoff: () => 0, max: 3 },
      })
    ).rejects.toMatchObject({
      code: "Conflict",
      message: expect.stringContaining("chunk upload failed (HTTP 409)"),
    });
    expect(calls).toBe(1);
  });

  test("abort after a refused first chunk leaves the existing file alone", async () => {
    // Appwrite refuses a chunked upload onto an existing file ID; nothing of
    // this upload landed, so discarding it must not delete that file.
    installFetch(() => new Response("exists", { status: 409 }));
    const files = new Files({ adapter: adapter() });
    const control = new UploadControl();
    await expect(
      files.upload("existing", "data", { control, retries: 0 })
    ).rejects.toMatchObject({ code: "Conflict" });
    await control.abort();
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("abort resumed from a token with uploaded chunks deletes the partial", async () => {
    const adapterInstance = adapter();
    const driver = adapterInstance.resumableUpload?.("doc", {});

    if (driver?.mode !== "offset") {
      throw new Error("expected an offset driver");
    }

    driver.adopt({
      contentType: "application/octet-stream",
      fileId: "doc",
      key: "doc",
      offset: FIVE_MIB,
      provider: "appwrite",
    });
    await driver.discard();
    expect(deleteFileMock).toHaveBeenCalledTimes(1);
  });

  test("discard swallows a failed partial-file lookup", async () => {
    getFileMock.mockRejectedValueOnce(new Error("lookup failed"));
    const driver = adapter().resumableUpload?.("doc", {});

    if (driver?.mode !== "offset") {
      throw new Error("expected an offset driver");
    }

    driver.adopt({
      contentType: "application/octet-stream",
      fileId: "doc",
      key: "doc",
      offset: FIVE_MIB,
      provider: "appwrite",
    });
    await expect(driver.discard()).resolves.toBeUndefined();
    expect(deleteFileMock).not.toHaveBeenCalled();
  });

  test("driver calls before begin/adopt fail as Invalid", () => {
    const driver = adapter().resumableUpload?.("doc", {});

    if (driver?.mode !== "offset") {
      throw new Error("expected an offset driver");
    }

    expect(() => driver.probe()).toThrow(
      "appwrite: resumable upload not started."
    );
  });

  test("resumable requires an API key (not a keyless or pre-built client)", async () => {
    // The chunked path is raw HTTP authenticated with the key, so without one
    // (no key configured, or a pre-built client that keeps it private) no
    // driver is attached and `capabilities.resumable` reports false.
    delete process.env.APPWRITE_API_KEY;
    delete process.env.APPWRITE_KEY;

    for (const adapterInstance of [
      appwrite({ bucket: BUCKET, endpoint: ENDPOINT, projectId: PROJECT_ID }),
      appwrite({ bucket: BUCKET, client: new Storage(new Client()) }),
      appwrite({ bucket: BUCKET, client: new Client() }),
    ]) {
      expect(adapterInstance.resumableUpload).toBeUndefined();
      const files = new Files({ adapter: adapterInstance });
      expect(files.capabilities.resumable).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- each adapter is checked in turn.
      await expect(
        files.upload("x", "data", { control: new UploadControl() })
      ).rejects.toMatchObject({
        code: "Unsupported",
        message: expect.stringMatching(/resumable uploads are not supported/u),
      });
    }

    expect(new Files({ adapter: adapter() }).capabilities.resumable).toBe(true);
  });

  test("metadata and cacheControl are rejected", async () => {
    const files = new Files({ adapter: adapter() });
    await expect(
      files.upload("m", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
    await expect(
      files.upload("c", "data", {
        cacheControl: "public",
        control: new UploadControl(),
      })
    ).rejects.toThrow(/cacheControl/u);
  });

  test("resuming a mismatched key throws", async () => {
    const files = new Files({ adapter: adapter() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      fileId: "other",
      key: "other",
      offset: 0,
      provider: "appwrite",
    };

    await expect(
      files.upload("doc", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });

  test("resuming a non-appwrite token throws", async () => {
    const files = new Files({ adapter: adapter() });

    const token = {
      bucket: "b",
      key: "x",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("x", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/Cannot resume a gcs/u);
  });
});
