import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";

import type { BoxClient } from "box-typescript-sdk-gen";
import { BoxApiError } from "box-typescript-sdk-gen/box/errors";
import { DataSanitizer } from "box-typescript-sdk-gen/internal/logging.generated";
import { NetworkSession } from "box-typescript-sdk-gen/networking/network.generated";

import { box, mapBoxError } from "../src/box/index.js";
import { Files, FilesError, UploadControl } from "../src/index.js";
import type {
  OffsetResumableDriver,
  ResumableUploadSession,
} from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { unrangedResponse } from "./unranged-response.js";

// Read helpers (an `await` result is never dereferenced inline).
const sizeOf = async (
  files: { head: (key: string) => Promise<{ size: number }> },
  key: string
): Promise<number> => {
  const info = await files.head(key);

  return info.size;
};

const textOf = async (
  files: {
    download: (key: string) => Promise<{ text: () => Promise<string> }>;
  },
  key: string
): Promise<string> => {
  const file = await files.download(key);

  return await file.text();
};

const stubFetchCapturing = (sink: { signal?: AbortSignal }) => {
  globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
    sink.signal = init?.signal ?? undefined;

    return Promise.resolve(new Response("hi", { status: 200 }));
  }) as typeof fetch;
};

interface FakeFile {
  type: "file";
  id: string;
  name: string;
  parentId: string;
  size: number;
  etag: string;
  modifiedAt: string;
  bytes: Buffer;
  sharedLink?: { url: string; downloadUrl: string };
}

interface FakeFolder {
  type: "folder";
  id: string;
  name: string;
  parentId: string | null;
}

type FakeItem = FakeFile | FakeFolder;

const STABLE_MODIFIED = "2024-01-02T03:04:05Z";
const STABLE_MODIFIED_MS = new Date(STABLE_MODIFIED).getTime();

let store: Map<string, FakeItem>;
let nextId = 0;

const newId = (): string => {
  nextId += 1;

  return `id_${nextId}`;
};

const ROOT_ID = "0";

const seedRoot = () => {
  store.set(ROOT_ID, {
    id: ROOT_ID,
    name: "root",
    parentId: null,
    type: "folder",
  });
};

const findChild = (parentId: string, name: string): FakeItem | undefined => {
  for (const item of store.values()) {
    if (
      (item.type === "file" || item.type === "folder") &&
      item.parentId === parentId &&
      item.name === name
    ) {
      return item;
    }
  }

  return undefined;
};

// Construct a BoxApiError-shaped object — matches the duck-typing in
// `mapBoxError` (looks for `responseInfo.statusCode` / `responseInfo.code`).
const apiError = (statusCode: number, code: string, message?: string) => {
  const err = new Error(message ?? code) as Error & {
    responseInfo: { statusCode: number; code: string };
  };

  err.responseInfo = { code, statusCode };

  return err;
};

// A real BoxApiError, built with the fields the SDK's network client passes.
const sdkApiError = (status: number) =>
  new BoxApiError({
    dataSanitizer: new DataSanitizer({}),
    message: `${status} "Box says no"; Request ID: "r1"`,
    requestInfo: { headers: {}, method: "GET", queryParams: {}, url: "u" },
    responseInfo: { body: {}, headers: {}, statusCode: status },
    timestamp: "0",
  });

// ===== Manager mocks =====

const getFolderItemsMock = mock(
  (
    folderId: string,
    optionals?: {
      queryParams?: {
        offset?: number;
        limit?: number;
        usemarker?: boolean;
        marker?: string;
      };
    }
  ) => {
    const folder = store.get(folderId);

    if (!folder || folder.type !== "folder") {
      return Promise.reject(apiError(404, "not_found", "folder not found"));
    }

    const query = optionals?.queryParams;

    // Box rejects offset paging past 10000; marker paging is the fix.
    if ((query?.offset ?? 0) > 10_000) {
      return Promise.reject(apiError(400, "bad_request", "offset too large"));
    }

    // Markers are opaque to the adapter; the fake encodes the next offset.
    const offset = query?.usemarker
      ? Number(query.marker?.replace(/^mk_/u, "") ?? 0)
      : (query?.offset ?? 0);

    const limit = query?.limit ?? 1000;

    const children = [...store.values()].flatMap((it) =>
      (it.type === "file" || it.type === "folder") && it.parentId === folderId
        ? [
            {
              etag: it.type === "file" ? it.etag : undefined,
              id: it.id,
              modifiedAt: it.type === "file" ? it.modifiedAt : undefined,
              name: it.name,
              size: it.type === "file" ? it.size : undefined,
              type: it.type,
            },
          ]
        : []
    );

    const slice = children.slice(offset, offset + limit);
    const next = offset + limit;

    // Marker paging returns `nextMarker` and omits `totalCount`.
    return Promise.resolve({
      entries: slice,
      nextMarker:
        query?.usemarker && next < children.length ? `mk_${next}` : null,
      ...(!query?.usemarker && { totalCount: children.length }),
    });
  }
);

const createFolderMock = mock(
  (body: { name: string; parent: { id: string } }) => {
    const parent = store.get(body.parent.id);

    if (!parent || parent.type !== "folder") {
      return Promise.reject(apiError(404, "not_found"));
    }

    const existing = findChild(body.parent.id, body.name);

    if (existing) {
      return Promise.reject(apiError(409, "item_name_in_use"));
    }

    const id = newId();

    const folder: FakeFolder = {
      id,
      name: body.name,
      parentId: body.parent.id,
      type: "folder",
    };

    store.set(id, folder);

    return Promise.resolve({ id, name: body.name, type: "folder" });
  }
);

const getFileByIdMock = mock((fileId: string) => {
  const file = store.get(fileId);

  if (!file || file.type !== "file") {
    return Promise.reject(apiError(404, "not_found"));
  }

  return Promise.resolve({
    etag: file.etag,
    id: file.id,
    modifiedAt: file.modifiedAt,
    name: file.name,
    sharedLink: file.sharedLink,
    size: file.size,
    type: "file",
  });
});

const deleteFileByIdMock = mock((fileId: string) => {
  const file = store.get(fileId);

  if (!file || file.type !== "file") {
    return Promise.reject(apiError(404, "not_found"));
  }

  store.delete(fileId);

  return Promise.resolve();
});

const copyFileMock = mock(
  (fileId: string, body: { name?: string; parent: { id: string } }) => {
    const src = store.get(fileId);

    if (!src || src.type !== "file") {
      return Promise.reject(apiError(404, "not_found"));
    }

    const dest = store.get(body.parent.id);

    if (!dest || dest.type !== "folder") {
      return Promise.reject(apiError(404, "not_found"));
    }

    const name = body.name ?? src.name;

    if (findChild(body.parent.id, name)) {
      return Promise.reject(apiError(409, "item_name_in_use"));
    }

    const id = newId();

    const copy: FakeFile = {
      bytes: Buffer.from(src.bytes),
      etag: `etag_${id}`,
      id,
      modifiedAt: STABLE_MODIFIED,
      name,
      parentId: body.parent.id,
      size: src.size,
      type: "file",
    };

    store.set(id, copy);

    return Promise.resolve({ id, name, type: "file" });
  }
);

const readReadable = async (stream: unknown): Promise<Buffer> => {
  if (stream instanceof Readable) {
    const chunks: Buffer[] = [];

    for await (const chunk of stream) {
      chunks.push(
        Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer)
      );
    }

    return Buffer.concat(chunks);
  }

  if (stream instanceof Uint8Array) {
    return Buffer.from(stream.buffer, stream.byteOffset, stream.byteLength);
  }

  return Buffer.alloc(0);
};

const uploadFileMock = mock(
  async (body: {
    attributes: { name: string; parent: { id: string } };
    file: unknown;
  }) => {
    const parent = store.get(body.attributes.parent.id);

    if (!parent || parent.type !== "folder") {
      throw apiError(404, "not_found");
    }

    const existing = findChild(body.attributes.parent.id, body.attributes.name);

    if (existing) {
      throw apiError(409, "item_name_in_use");
    }

    const bytes = await readReadable(body.file);
    const id = newId();

    const file: FakeFile = {
      bytes,
      etag: `etag_${id}`,
      id,
      modifiedAt: STABLE_MODIFIED,
      name: body.attributes.name,
      parentId: body.attributes.parent.id,
      size: bytes.byteLength,
      type: "file",
    };

    store.set(id, file);

    return {
      entries: [
        {
          etag: file.etag,
          id,
          modifiedAt: file.modifiedAt,
          name: file.name,
          size: file.size,
          type: "file",
        },
      ],
    };
  }
);

const uploadFileVersionMock = mock(
  async (
    fileId: string,
    body: { attributes: { name: string }; file: unknown }
  ) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      throw apiError(404, "not_found");
    }

    const bytes = await readReadable(body.file);
    file.bytes = bytes;
    file.size = bytes.byteLength;
    file.etag = `etag_${file.id}_v2`;
    file.modifiedAt = STABLE_MODIFIED;
    file.name = body.attributes.name;

    return {
      entries: [
        {
          etag: file.etag,
          id: file.id,
          modifiedAt: file.modifiedAt,
          name: file.name,
          size: file.size,
          type: "file",
        },
      ],
    };
  }
);

const uploadBigFileMock = mock(
  async (
    file: unknown,
    fileName: string,
    fileSize: number,
    parentFolderId: string
  ) => {
    const parent = store.get(parentFolderId);

    if (!parent || parent.type !== "folder") {
      throw apiError(404, "not_found");
    }

    // The SDK helper always opens a NEW-file session, which Box refuses when
    // the name is already taken in that folder.
    if (findChild(parentFolderId, fileName)) {
      throw apiError(409, "item_name_in_use");
    }

    const bytes = await readReadable(file);
    const id = newId();

    const fakeFile: FakeFile = {
      bytes,
      etag: `etag_${id}`,
      id,
      modifiedAt: STABLE_MODIFIED,
      name: fileName,
      parentId: parentFolderId,
      size: fileSize,
      type: "file",
    };

    store.set(id, fakeFile);

    return {
      etag: fakeFile.etag,
      id,
      modifiedAt: fakeFile.modifiedAt,
      name: fakeFile.name,
      size: fakeFile.size,
      type: "file",
    };
  }
);

// Existing-file chunked upload sessions. Models Box's server-side checks:
// per-part SHA-1 digests and content ranges must match the bytes, and the
// commit digest must match the whole file.
interface FakeSession {
  fileId: string;
  fileName?: string;
  fileSize: number;
  received: Buffer[];
}

const FAKE_PART_SIZE = 20 * 1024 * 1024;
let sessions: Map<string, FakeSession>;

const sha1Base64 = (data: Buffer): string =>
  createHash("sha1").update(data).digest("base64");

const createFileUploadSessionForExistingFileMock = mock(
  (fileId: string, body: { fileSize: number; fileName?: string }) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(apiError(404, "not_found"));
    }

    const id = `sess_${newId()}`;
    sessions.set(id, {
      fileId,
      fileName: body.fileName,
      fileSize: body.fileSize,
      received: [],
    });

    return Promise.resolve({
      id,
      numPartsProcessed: 0,
      partSize: FAKE_PART_SIZE,
      totalParts: Math.ceil(body.fileSize / FAKE_PART_SIZE),
    });
  }
);

const uploadFilePartMock = mock(
  async (
    sessionId: string,
    stream: unknown,
    headers: { digest: string; contentRange: string }
  ) => {
    const session = sessions.get(sessionId);

    if (!session) {
      throw apiError(404, "not_found");
    }

    const chunk = await readReadable(stream);

    const range = /^bytes (?<start>\d+)-(?<end>\d+)\/(?<total>\d+)$/u.exec(
      headers.contentRange
    );

    const start = Number(range?.groups?.start);
    const end = Number(range?.groups?.end);

    if (
      !range ||
      Number(range.groups?.total) !== session.fileSize ||
      end - start + 1 !== chunk.byteLength ||
      headers.digest !== `sha=${sha1Base64(chunk)}`
    ) {
      throw apiError(400, "bad_digest");
    }

    session.received.push(chunk);

    return {
      part: {
        offset: start,
        partId: `part_${session.received.length}`,
        sha1: createHash("sha1").update(chunk).digest("hex"),
        size: chunk.byteLength,
      },
    };
  }
);

const createFileUploadSessionCommitMock = mock(
  (
    sessionId: string,
    body: { parts: { partId?: string }[] },
    headers: { digest: string }
  ) => {
    const session = sessions.get(sessionId);

    if (!session) {
      return Promise.reject(apiError(404, "not_found"));
    }

    const bytes = Buffer.concat(session.received);

    if (
      body.parts.length !== session.received.length ||
      bytes.byteLength !== session.fileSize ||
      headers.digest !== `sha=${sha1Base64(bytes)}`
    ) {
      return Promise.reject(apiError(400, "bad_digest"));
    }

    const file = store.get(session.fileId) as FakeFile;
    file.bytes = bytes;
    file.size = bytes.byteLength;
    file.etag = `etag_${file.id}_v2`;
    file.modifiedAt = STABLE_MODIFIED;
    file.name = session.fileName ?? file.name;
    sessions.delete(sessionId);

    return Promise.resolve({
      entries: [
        {
          etag: file.etag,
          id: file.id,
          modifiedAt: file.modifiedAt,
          name: file.name,
          size: file.size,
          type: "file",
        },
      ],
    });
  }
);

const getDownloadFileUrlMock = mock((fileId: string) => {
  const file = store.get(fileId);

  if (!file || file.type !== "file") {
    return Promise.reject(apiError(404, "not_found"));
  }

  return Promise.resolve(`https://dl.box.test/${fileId}`);
});

const downloadFileMock = mock((fileId: string) => {
  const file = store.get(fileId);

  if (!file || file.type !== "file") {
    return Promise.reject(apiError(404, "not_found"));
  }

  return Promise.resolve(Readable.from(file.bytes));
});

const addShareLinkToFileMock = mock(
  (fileId: string, _body: unknown, _query: unknown) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(apiError(404, "not_found"));
    }

    if (file.sharedLink) {
      return Promise.reject(apiError(409, "item_name_in_use"));
    }

    file.sharedLink = {
      downloadUrl: `https://app.box.test/d/${fileId}/dl`,
      url: `https://app.box.test/s/${fileId}`,
    };

    return Promise.resolve({ id: fileId, sharedLink: file.sharedLink });
  }
);

const getSharedLinkForFileMock = mock((fileId: string, _query: unknown) => {
  const file = store.get(fileId);

  if (!file || file.type !== "file") {
    return Promise.reject(apiError(404, "not_found"));
  }

  return Promise.resolve({ id: fileId, sharedLink: file.sharedLink });
});

const fakeClient = {
  chunkedUploads: {
    createFileUploadSessionCommit: createFileUploadSessionCommitMock,
    createFileUploadSessionForExistingFile:
      createFileUploadSessionForExistingFileMock,
    uploadBigFile: uploadBigFileMock,
    uploadFilePart: uploadFilePartMock,
  },
  downloads: {
    downloadFile: downloadFileMock,
    getDownloadFileUrl: getDownloadFileUrlMock,
  },
  files: {
    copyFile: copyFileMock,
    deleteFileById: deleteFileByIdMock,
    getFileById: getFileByIdMock,
  },
  folders: {
    createFolder: createFolderMock,
    getFolderItems: getFolderItemsMock,
  },
  sharedLinksFiles: {
    addShareLinkToFile: addShareLinkToFileMock,
    getSharedLinkForFile: getSharedLinkForFileMock,
  },
  uploads: {
    uploadFile: uploadFileMock,
    uploadFileVersion: uploadFileVersionMock,
  },
} as unknown as BoxClient;

const baseOpts = { client: fakeClient };

const allMocks = [
  getFolderItemsMock,
  createFolderMock,
  getFileByIdMock,
  deleteFileByIdMock,
  copyFileMock,
  uploadFileMock,
  uploadFileVersionMock,
  uploadBigFileMock,
  createFileUploadSessionForExistingFileMock,
  uploadFilePartMock,
  createFileUploadSessionCommitMock,
  getDownloadFileUrlMock,
  downloadFileMock,
  addShareLinkToFileMock,
  getSharedLinkForFileMock,
];

beforeEach(() => {
  store = new Map();
  sessions = new Map();
  nextId = 0;
  seedRoot();

  for (const m of allMocks) {
    m.mockClear();
  }
});

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const stubFetchToServeStore = () => {
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url.toString();
    const m = u.match(/\/(?<last>[^/]+)$/u);
    const id = m?.[1];

    if (!id) {
      return Promise.resolve(new Response(null, { status: 404 }));
    }

    const file = store.get(id);

    if (!file || file.type !== "file") {
      return Promise.resolve(new Response(null, { status: 404 }));
    }

    return Promise.resolve(
      new Response(file.bytes.toString("utf-8"), { status: 200 })
    );
  }) as typeof fetch;
};

// OAuth refresh-token rotation helpers.
interface OAuthTestToken {
  accessToken?: string;
  refreshToken?: string;
}

interface OAuthAdapter {
  _authHandle: { ensureReady: () => Promise<void> };
  raw: {
    auth: {
      refreshToken: (session: unknown) => Promise<OAuthTestToken>;
      tokenStorage: { clear: () => Promise<undefined> };
    };
  };
}

const memoryStorage = () => {
  const state: { current?: OAuthTestToken; stores: number } = { stores: 0 };

  return {
    state,
    storage: {
      clear: () => {
        state.current = undefined;

        return Promise.resolve();
      },
      get: () => Promise.resolve(state.current),
      store: (token: OAuthTestToken) => {
        state.current = token;
        state.stores += 1;

        return Promise.resolve();
      },
    },
  };
};

const oauthAdapter = (
  storage: ReturnType<typeof memoryStorage>["storage"],
  refreshToken = "rt-1"
) =>
  box({
    oauth: {
      clientId: "ci",
      clientSecret: "cs",
      refreshToken,
      tokenStorage: storage,
    },
  }) as unknown as OAuthAdapter;

// Box answers each refresh with a new, rotated refresh token.
const tokenEndpoint = () => {
  let issued = 1;

  const fetchMock = mock(async (_opts: { data?: Record<string, unknown> }) => {
    await delay(1);
    issued += 1;

    return {
      content: Readable.from([]),
      data: {
        access_token: `at-${issued}`,
        expires_in: 3600,
        refresh_token: `rt-${issued}`,
        token_type: "bearer",
      },
      headers: {},
      status: 200,
    };
  });

  return {
    fetchMock,
    session: new NetworkSession({
      networkClient: { fetch: fetchMock } as never,
    }),
  };
};

// Simulates another process deleting `key` and re-uploading it, which
// gives it a new Box id while this instance still caches the old one.
const recreateElsewhere = async (key: string, body: string) => {
  for (const [id, item] of store) {
    if (item.type === "file" && item.name === key) {
      store.delete(id);
    }
  }

  await new Files({ adapter: box(baseOpts) }).upload(key, body);
};

// Reads `store` at call time: it is reassigned per test.
const storedFileId = (name: string) =>
  [...store.values()].find((it) => it.type === "file" && it.name === name)?.id;

describe("box adapter", () => {
  test("missing auth throws at construction", () => {
    expect(() => box({})).toThrow(/missing auth/iu);
    expect(() => box({})).toThrow(expect.objectContaining({ code: "Invalid" }));
  });

  test("multiple auth methods throw at construction", () => {
    expect(() =>
      box({
        ccg: { clientId: "c", clientSecret: "s", enterpriseId: "e" },
        developerToken: "tok",
      })
    ).toThrow(/exactly one/iu);
    expect(() =>
      box({
        ccg: { clientId: "c", clientSecret: "s", enterpriseId: "e" },
        developerToken: "tok",
      })
    ).toThrow(expect.objectContaining({ code: "Invalid" }));
  });

  test("ccg without enterpriseId or userId throws", () => {
    expect(() => box({ ccg: { clientId: "c", clientSecret: "s" } })).toThrow(
      /enterpriseId.*userId/iu
    );
    expect(() => box({ ccg: { clientId: "c", clientSecret: "s" } })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("env BOX_DEVELOPER_TOKEN fallback works", () => {
    process.env.BOX_DEVELOPER_TOKEN = "env-tok";

    try {
      const adapter = box({});
      expect(adapter.name).toBe("box");
    } finally {
      delete process.env.BOX_DEVELOPER_TOKEN;
    }
  });

  test("upload writes to root folder by default", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    stubFetchToServeStore();

    const result = await files.upload("a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result.key).toBe("a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toMatch(/^etag_/u);
    expect(result.lastModified).toBe(STABLE_MODIFIED_MS);

    const [call] = uploadFileMock.mock.calls;
    expect(call?.[0]?.attributes?.name).toBe("a.txt");
    expect(call?.[0]?.attributes?.parent?.id).toBe(ROOT_ID);
  });

  test("upload auto-creates intermediate folders", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("docs/sub/a.txt", "hi");
    expect(createFolderMock).toHaveBeenCalledTimes(2);
    expect(createFolderMock.mock.calls[0]?.[0]?.name).toBe("docs");
    expect(createFolderMock.mock.calls[1]?.[0]?.name).toBe("sub");

    const stored = [...store.values()].find(
      (it) => it.type === "file" && it.name === "a.txt"
    ) as FakeFile | undefined;

    expect(stored).toBeDefined();
  });

  test("upload of an existing key calls uploadFileVersion", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "v1");
    uploadFileMock.mockClear();
    await files.upload("a.txt", "v2");
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(uploadFileVersionMock).toHaveBeenCalledTimes(1);

    const file = [...store.values()].find(
      (it) => it.type === "file" && it.name === "a.txt"
    ) as FakeFile | undefined;

    expect(file?.bytes.toString("utf-8")).toBe("v2");
  });

  test("upload with publicByDefault creates a shared link", async () => {
    const files = new Files({
      adapter: box({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    expect(addShareLinkToFileMock).toHaveBeenCalledTimes(1);
  });

  test("upload accepts a ReadableStream and collects all chunks", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const enc = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("part-1-"));
        controller.enqueue(enc.encode("part-2"));
        controller.close();
      },
    });

    const r = await files.upload("streamed.txt", stream);
    expect(r.size).toBe("part-1-part-2".length);
    stubFetchToServeStore();
    const f = await files.download("streamed.txt");
    expect(await f.text()).toBe("part-1-part-2");
  });

  test("upload accepts an ArrayBuffer", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const ab = new TextEncoder().encode("ab-body").buffer as ArrayBuffer;
    const r = await files.upload("ab.bin", ab);
    expect(r.size).toBe("ab-body".length);
  });

  test("upload accepts a Blob and inherits its type", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const blob = new Blob(["blob-body"], { type: "application/x-test" });
    const r = await files.upload("blob.dat", blob);
    expect(r.contentType).toBe("application/x-test");
    expect(r.size).toBe("blob-body".length);
  });

  test("upload rejects metadata", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { metadata: { foo: "bar" } })
    ).rejects.toThrow(/metadata.*not supported/iu);
  });

  test("upload rejects cacheControl", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl.*not supported/iu);
  });

  test("download returns bytes and metadata", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    stubFetchToServeStore();
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("hi");
    expect(f.lastModified).toBe(STABLE_MODIFIED_MS);
    expect(f.etag).toMatch(/^etag_/u);
    expect(f.type).toBe("text/plain; charset=utf-8");
  });

  test("download (stream) fetches via signed URL", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "stream-bytes");
    stubFetchToServeStore();
    const f = await files.download("a.txt", { as: "stream" });
    const reader = f.stream().getReader();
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

    expect(total).toBe("stream-bytes".length);
  });

  test("download with a range sends a Range header and returns the slice", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("r.txt", "0123456789", { contentType: "text/plain" });
    let seenRange: string | null | undefined;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      void url;
      seenRange = new Headers(init?.headers).get("range");

      return Promise.resolve(
        new Response("234", {
          headers: { "content-length": "3" },
          status: 206,
        })
      );
    }) as typeof fetch;
    const f = await files.download("r.txt", { range: { end: 4, start: 2 } });
    expect(seenRange).toBe("bytes=2-4");
    expect(await f.text()).toBe("234");
    expect(f.size).toBe(3);
  });

  test("download (stream) throws when the response has no body", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    globalThis.fetch = ((_url: string | URL | Request) =>
      Promise.resolve(new Response(null, { status: 200 }))) as typeof fetch;
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("download (stream) with a range reports the slice length", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("r.txt", "0123456789");
    globalThis.fetch = ((_url: string | URL | Request) =>
      Promise.resolve(
        new Response("789", { headers: { "content-length": "3" }, status: 206 })
      )) as typeof fetch;

    const f = await files.download("r.txt", {
      as: "stream",
      range: { start: 7 },
    });

    expect(f.size).toBe(3);
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("r.txt", "0123456789");
    const { response, state } = unrangedResponse();
    globalThis.fetch = (() =>
      Promise.resolve(response)) as unknown as typeof fetch;

    await expect(
      files.download("r.txt", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
    expect(state.cancelled).toBe(true);
  });

  test("head returns plain metadata without touching the body", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const before = getDownloadFileUrlMock.mock.calls.length;
    const f = await files.head("a.txt");
    expect(f.key).toBe("a.txt");
    expect(f.size).toBe(2);
    expect(f.etag).toMatch(/^etag_/u);
    expect(f.contentType).toBe("text/plain; charset=utf-8");
    expect("text" in f).toBe(false);
    expect(getDownloadFileUrlMock.mock.calls.length).toBe(before);
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("delete is idempotent on missing keys", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.delete("ghost.txt");
  });

  test("delete removes existing item", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    await files.delete("a.txt");
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("copy duplicates the source file at the destination key", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("from.txt", "hi");
    await files.copy("from.txt", "to.txt");
    stubFetchToServeStore();
    const head = await files.head("to.txt");
    expect(head.key).toBe("to.txt");
    expect(head.size).toBe(2);
  });

  test("copy creates intermediate folders for the destination", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("from.txt", "hi");
    createFolderMock.mockClear();
    await files.copy("from.txt", "deep/nested/to.txt");
    expect(createFolderMock).toHaveBeenCalledTimes(2);
  });

  test("list returns files in the root folder", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "x");
    await files.upload("b.txt", "y");
    const r = await files.list();
    expect(r.items.map((i) => i.key).toSorted()).toEqual(["a.txt", "b.txt"]);
  });

  test("a delimiter returns subfolders as common prefixes", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "x");
    store.set("sub1", {
      id: "sub1",
      name: "photos",
      parentId: ROOT_ID,
      type: "folder",
    });
    const r = await files.list({ delimiter: "/" });
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
    expect(r.prefixes).toEqual(["photos/"]);
  });

  test("box only supports the / delimiter", async () => {
    // `delimiter: "slash"` lets the Files wrapper refuse it up front…
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/only the "\/" delimiter/u),
    });
    // …and the adapter still guards a direct call.
    await expect(box(baseOpts).list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/^box: only supports the "\/" delimiter/u),
    });
  });

  test("list applies prefix filter", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("alpha.txt", "x");
    await files.upload("beta.txt", "x");
    const r = await files.list({ prefix: "alp" });
    expect(r.items.map((i) => i.key)).toEqual(["alpha.txt"]);
  });

  test("list paginates via cursor when results fill the limit", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "x");
    await files.upload("b.txt", "y");
    await files.upload("c.txt", "z");
    const r1 = await files.list({ limit: 2 });
    expect(r1.items).toHaveLength(2);
    expect(r1.cursor).toBe("mk_2");
    const r2 = await files.list({ cursor: r1.cursor, limit: 2 });
    expect(r2.items).toHaveLength(1);
    expect(r2.cursor).toBeUndefined();
    // Marker-based, never offset-based (Box caps `offset` at 10000).
    const query = getFolderItemsMock.mock.calls.at(-1)?.[1]?.queryParams;
    expect(query).toMatchObject({ marker: "mk_2", usemarker: true });
    expect(query?.offset).toBeUndefined();
  });

  test("a prefix with a folder part lists that folder with full keys", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("top.txt", "x");
    await files.upload("photos/cover.jpg", "cover");
    await files.upload("photos/cat.jpg", "cat");
    await files.upload("photos/2024/a.jpg", "a");
    const folded = await files.list({ delimiter: "/", prefix: "photos/" });
    expect(folded.items.map((i) => i.key).toSorted()).toEqual([
      "photos/cat.jpg",
      "photos/cover.jpg",
    ]);
    expect(folded.prefixes).toEqual(["photos/2024/"]);
    // Following a returned folder prefix lists that folder.
    const nested = await files.list({ delimiter: "/", prefix: "photos/2024/" });
    expect(nested.items.map((i) => i.key)).toEqual(["photos/2024/a.jpg"]);
    // The remainder after the last "/" filters by child name, and the
    // listed keys resolve for later reads.
    const filtered = await files.list({ prefix: "photos/ca" });
    expect(filtered.items.map((i) => i.key)).toEqual(["photos/cat.jpg"]);
    stubFetchToServeStore();
    const [cat] = filtered.items;
    const got = await files.download(cat?.key ?? "");
    expect(await got.text()).toBe("cat");
  });

  test("a Files client prefix lists the matching folder", async () => {
    const files = new Files({ adapter: box(baseOpts), prefix: "tenant" });
    await files.upload("a.txt", "x");
    await files.upload("sub/b.txt", "x");
    // A flat (undelimited) listing skips the subfolder.
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
    expect(r.prefixes).toBeUndefined();
  });

  test("a prefix into a missing folder lists nothing", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "x");
    expect(await files.list({ prefix: "ghost/" })).toEqual({ items: [] });
  });

  test("a prefix through a file (not a folder) surfaces Conflict", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "x");
    await expect(files.list({ prefix: "a.txt/" })).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("url returns signed download URL by default", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toBe(
      `https://dl.box.test/${[...store.values()].find((it) => it.type === "file" && it.name === "a.txt")?.id}`
    );
  });

  test("url returns shared-link URL when publicByDefault is true", async () => {
    const files = new Files({
      adapter: box({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toMatch(/^https:\/\/app\.box\.test\/d\//u);
  });

  test("url returns publicBaseUrl-joined path when set", async () => {
    const files = new Files({
      adapter: box({
        ...baseOpts,
        publicBaseUrl: "https://cdn.example.com/files",
      }),
    });

    const url = await files.url("a.txt");
    expect(url).toBe("https://cdn.example.com/files/a.txt");
  });

  test("signedUrl is supported in every mode; publicUrl follows the public modes", () => {
    // Box sets the tokenized URL's lifetime server-side, so `expiresIn` is
    // advisory: `expiry: "provider"`. The public modes still mint one when
    // asked for `expiresIn`.
    for (const [opts, publicUrl] of [
      [{}, false],
      [{ publicByDefault: true }, true],
      [{ publicBaseUrl: "https://cdn.example" }, true],
    ] as const) {
      const caps = new Files({ adapter: box({ ...baseOpts, ...opts }) })
        .capabilities;

      expect(caps.signedUrl).toEqual({
        contentType: false,
        disposition: false,
        expiry: "provider",
        supported: true,
      });
      expect(caps.publicUrl).toBe(publicUrl);
    }
  });

  for (const [mode, opts, permanent] of [
    ["the default mode", {}, /^https:\/\/dl\.box\.test\//u],
    [
      "publicByDefault",
      { publicByDefault: true },
      /^https:\/\/app\.box\.test\/d\//u,
    ],
    [
      "publicBaseUrl",
      { publicBaseUrl: "https://cdn.example.com/files" },
      /^https:\/\/cdn\.example\.com\/files\/a\.txt$/u,
    ],
  ] as const) {
    test(`url with expiresIn mints a tokenized download URL under ${mode}`, async () => {
      const files = new Files({ adapter: box({ ...baseOpts, ...opts }) });
      await files.upload("a.txt", "hi");
      expect(await files.url("a.txt", { expiresIn: 60 })).toBe(
        `https://dl.box.test/${storedFileId("a.txt")}`
      );
      // A plain url() keeps this mode's usual link.
      expect(await files.url("a.txt")).toMatch(permanent);
    });
  }

  test("declares its capabilities", () => {
    const caps = new Files({ adapter: box(baseOpts) }).capabilities;
    expect(caps.cacheControl).toBe(false);
    expect(caps.delimiter).toBe("slash");
    expect(caps.metadata).toBe(false);
    expect(caps.rangeRead).toBe(true);
    expect(caps.resumable).toBe(true);
    expect(caps.serverSideCopy).toBe(true);
    // signedUploadUrl() always throws: Box needs a multipart POST.
    expect(caps.signedUpload).toEqual({
      contentType: false,
      maxSize: false,
      supported: false,
    });
    expect(caps.uploadProgress).toBe(false);
  });

  test("url throws on responseContentDisposition", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/responseContentDisposition/u),
    });
    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("signedUploadUrl throws", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/signedUploadUrl is not supported/iu),
    });
  });

  test("rootFolderId nests virtual keys under the configured folder", async () => {
    // Pre-create a non-root folder, then point the adapter at it.
    const customRootId = "custom-root";
    store.set(customRootId, {
      id: customRootId,
      name: "SDK Storage",
      parentId: ROOT_ID,
      type: "folder",
    });

    const files = new Files({
      adapter: box({ ...baseOpts, rootFolderId: customRootId }),
    });

    await files.upload("a.txt", "hi");
    const [call] = uploadFileMock.mock.calls;
    expect(call?.[0]?.attributes?.parent?.id).toBe(customRootId);
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
  });

  test.each([
    [404, "not_found", "NotFound"],
    [404, undefined, "NotFound"],
    [401, "unauthorized", "Unauthorized"],
    [403, "access_denied_insufficient_permissions", "Unauthorized"],
    [409, "item_name_in_use", "Conflict"],
    [412, undefined, "Conflict"],
    [500, undefined, "Provider"],
  ] as const)(
    "mapBoxError classifies status=%s code=%s as %s",
    async (status, code, expected) => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "hi");

      // A NotFound on a cached id is re-resolved once, so a 404 answers both
      // attempts.
      for (let i = 0; i < (expected === "NotFound" ? 2 : 1); i += 1) {
        getFileByIdMock.mockImplementationOnce(() =>
          Promise.reject(apiError(status, code ?? "other"))
        );
      }

      const err = await files.head("a.txt").catch((error: unknown) => error);
      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe(expected);
    }
  );

  test("mapBoxError preserves the underlying error message", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");

    // Both the cached-id attempt and the re-resolved retry 404.
    for (let i = 0; i < 2; i += 1) {
      getFileByIdMock.mockImplementationOnce(() =>
        Promise.reject(apiError(404, "not_found", "the file is gone"))
      );
    }

    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).message).toBe("the file is gone");
  });

  test("OAuth refresh-token seed call is deferred to first API call", () => {
    // The OAuth path requires actual SDK auth construction; verify only
    // the construction doesn't throw and that calls without API access
    // don't trigger token storage I/O. (Real refresh exchange is
    // exercised only against a live Box server.)
    const adapter = box({
      oauth: {
        clientId: "ci",
        clientSecret: "cs",
        refreshToken: "rt",
      },
    });

    expect(adapter.name).toBe("box");
    expect(adapter.rootFolderId).toBe(ROOT_ID);
  });

  test("CCG construction wires through clientId + enterpriseId", () => {
    const adapter = box({
      ccg: {
        clientId: "ci",
        clientSecret: "cs",
        enterpriseId: "ent",
      },
    });

    expect(adapter.name).toBe("box");
  });

  test("CCG construction also accepts userId", () => {
    const adapter = box({
      ccg: {
        clientId: "ci",
        clientSecret: "cs",
        userId: "u-1",
      },
    });

    expect(adapter.name).toBe("box");
  });

  test("developerToken construction takes the explicit-arg path", () => {
    const adapter = box({ developerToken: "explicit-tok" });
    expect(adapter.name).toBe("box");
  });

  test("JWT construction via configJsonString reaches the JwtConfig.fromConfigJsonString branch", () => {
    // We don't expect the JSON to be valid Box JWT config — JwtConfig parses
    // it eagerly and will throw. The test just exercises that the adapter
    // routes the option to JwtConfig.fromConfigJsonString rather than
    // anywhere else.
    expect(() => box({ jwt: { configJsonString: "{}" } })).toThrow();
  });

  test("JWT construction via configFilePath reaches the JwtConfig.fromConfigFile branch", () => {
    expect(() =>
      box({ jwt: { configFilePath: "/nonexistent.json" } })
    ).toThrow();
  });

  test("upload accepts a non-Uint8Array typed-array view", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    // "loll" little-endian — exercises the typed-array view branch.
    const view = new Uint16Array([0x6f_6c, 0x6f_6c]);
    const r = await files.upload("view.bin", view);
    expect(r.size).toBe(view.byteLength);
  });

  test("upload of an empty key throws Invalid", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("/", "x")).rejects.toMatchObject({
      code: "Invalid",
    });
  });

  test("upload routes to chunkedUploads.uploadBigFile above 50 MB", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    // Avoid actually allocating 50 MB+ in the test by stubbing
    // normalizeBody upstream — we can't, so allocate a real 51 MB buffer.
    const big = Buffer.alloc(51 * 1024 * 1024, "x");
    const r = await files.upload("big.bin", big);
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(uploadBigFileMock).toHaveBeenCalledTimes(1);
    expect(createFileUploadSessionForExistingFileMock).not.toHaveBeenCalled();
    expect(r.size).toBe(big.byteLength);
  });

  test("re-uploading an existing key above 50 MB versions it through an existing-file session", async () => {
    // `uploadBigFile` always opens a NEW-file session, which Box 409s
    // (item_name_in_use) when the name is taken. The adapter must open an
    // existing-file session instead and drive the part/commit loop itself.
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("big.bin", "small first version");

    const firstId = [...store.values()].find(
      (it) => it.type === "file" && it.name === "big.bin"
    )?.id;

    const big = Buffer.alloc(51 * 1024 * 1024, "y");
    const r = await files.upload("big.bin", big);
    expect(r.size).toBe(big.byteLength);
    expect(uploadBigFileMock).not.toHaveBeenCalled();
    expect(createFileUploadSessionForExistingFileMock).toHaveBeenCalledTimes(1);
    expect(createFileUploadSessionForExistingFileMock.mock.calls[0]?.[0]).toBe(
      firstId
    );
    // 51 MiB at the fake's 20 MiB part size → 3 sequential parts.
    expect(uploadFilePartMock).toHaveBeenCalledTimes(3);
    expect(createFileUploadSessionCommitMock).toHaveBeenCalledTimes(1);

    // Still one file, now carrying the new bytes.
    const carriers = [...store.values()].filter(
      (it) => it.type === "file" && it.name === "big.bin"
    );

    expect(carriers).toHaveLength(1);
    expect(carriers[0]?.id).toBe(firstId);
    expect((carriers[0] as FakeFile).bytes.equals(big)).toBe(true);
  });

  test("existing-file chunked upload throws Provider when the session lacks an id/partSize", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("big.bin", "v1");
    createFileUploadSessionForExistingFileMock.mockImplementationOnce((() =>
      Promise.resolve({ numPartsProcessed: 0 })) as never);
    await expect(
      files.upload("big.bin", Buffer.alloc(51 * 1024 * 1024))
    ).rejects.toThrow(/id\/partSize/u);
  });

  test("existing-file chunked upload throws Provider when a part comes back empty", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("big.bin", "v1");
    uploadFilePartMock.mockImplementationOnce((() =>
      Promise.resolve({})) as never);
    await expect(
      files.upload("big.bin", Buffer.alloc(51 * 1024 * 1024))
    ).rejects.toThrow(/no part/u);
  });

  test("existing-file chunked upload throws Provider when the commit returns no file", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("big.bin", "v1");
    // A 202 (still processing) deserializes to `undefined` in the SDK.
    createFileUploadSessionCommitMock.mockImplementationOnce((() =>
      Promise.resolve()) as never);
    await expect(
      files.upload("big.bin", Buffer.alloc(51 * 1024 * 1024))
    ).rejects.toThrow(/commit returned/u);
  });

  test("upload accepts an empty metadata object (no rejection)", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi", { metadata: {} });
  });

  test("findChildByName paginates when the first page is full", async () => {
    // Pre-fill the root with > limit entries so the SDK's pagination code
    // path runs at least once. The mocked manager honours marker/limit, so
    // the next page call is real.
    const realLimit = 1000;

    for (let i = 0; i < realLimit + 5; i += 1) {
      const id = `bulk_${i}`;
      store.set(id, {
        bytes: Buffer.from(`x${i}`),
        etag: `etag_${id}`,
        id,
        modifiedAt: STABLE_MODIFIED,
        name: `bulk-${i}.txt`,
        parentId: ROOT_ID,
        size: 2,
        type: "file",
      });
    }

    const files = new Files({ adapter: box(baseOpts) });
    const head = await files.head(`bulk-${realLimit + 2}.txt`);
    expect(head.size).toBe(2);
    expect(getFolderItemsMock.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  test("findChildByName reaches entries past Box's 10000-offset cap", async () => {
    const count = 11_005;

    for (let i = 0; i < count; i += 1) {
      const id = `many_${i}`;
      store.set(id, {
        bytes: Buffer.from("xy"),
        etag: `etag_${id}`,
        id,
        modifiedAt: STABLE_MODIFIED,
        name: `many-${i}.txt`,
        parentId: ROOT_ID,
        size: 2,
        type: "file",
      });
    }

    const files = new Files({ adapter: box(baseOpts) });
    const head = await files.head(`many-${count - 1}.txt`);
    expect(head.size).toBe(2);
    expect(getFolderItemsMock.mock.calls.length).toBe(12);
  });

  test("resolveFolderId throws Conflict when a path segment exists as a file", async () => {
    // Pre-create a file named "docs" at root, then try to upload under
    // "docs/inner.txt".
    const fileId = "id_clash";
    store.set(fileId, {
      bytes: Buffer.from("hi"),
      etag: "etag_clash",
      id: fileId,
      modifiedAt: STABLE_MODIFIED,
      name: "docs",
      parentId: ROOT_ID,
      size: 2,
      type: "file",
    });
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("docs/inner.txt", "x")).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("folder cache hits avoid re-walking on subsequent uploads", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("nested/a.txt", "x");
    const itemsAfterFirst = getFolderItemsMock.mock.calls.length;
    await files.upload("nested/b.txt", "y");
    // Second upload reuses the cached "nested" folder ID — only the leaf
    // existence check should run, not the walk.
    expect(getFolderItemsMock.mock.calls.length).toBeLessThanOrEqual(
      itemsAfterFirst + 1
    );
  });

  test("list() with NotFound on getFolderItems surfaces NotFound", async () => {
    const files = new Files({
      adapter: box({ ...baseOpts, rootFolderId: "ghost" }),
    });

    await expect(files.list()).rejects.toMatchObject({ code: "NotFound" });
  });

  test("download error: signed-URL fetch returns non-OK", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 500 })
      )) as unknown as typeof fetch;
    await expect(files.download("a.txt")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("download error in stream mode surfaces Provider", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 500 })
      )) as unknown as typeof fetch;
    await expect(
      files.download("a.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("publicByDefault: re-uploading reuses the existing shared link (idempotent)", async () => {
    const files = new Files({
      adapter: box({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "v1");
    addShareLinkToFileMock.mockClear();
    // Second upload of the same key triggers uploadFileVersion + another
    // ensureSharedLink. The mock rejects with item_name_in_use the second
    // time, exercising the conflict-recovery path that re-fetches the
    // existing link.
    await files.upload("a.txt", "v2");
    expect(addShareLinkToFileMock).toHaveBeenCalledTimes(1);
    expect(getSharedLinkForFileMock).toHaveBeenCalledTimes(1);
  });

  test("url() falls back to fetchSharedLinkUrl when addShareLinkToFile yields no link", async () => {
    // Upload first (no publicByDefault so the upload path doesn't consume
    // our mockImplementationOnce queue). Then enable publicByDefault on a
    // separate adapter pointed at the same store to exercise url()'s
    // ensureSharedLink fallback.
    const writer = new Files({ adapter: box(baseOpts) });
    await writer.upload("a.txt", "hi");
    addShareLinkToFileMock.mockImplementationOnce(((fileId: string) =>
      Promise.resolve({ id: fileId })) as never);
    getSharedLinkForFileMock.mockImplementationOnce(((fileId: string) =>
      Promise.resolve({
        id: fileId,
        sharedLink: { downloadUrl: "https://fallback.box/d/x" },
      })) as never);

    const reader = new Files({
      adapter: box({ ...baseOpts, publicByDefault: true }),
    });

    const url = await reader.url("a.txt");
    expect(url).toBe("https://fallback.box/d/x");
  });

  test("url() throws Provider when no shared link is recoverable", async () => {
    const writer = new Files({ adapter: box(baseOpts) });
    await writer.upload("a.txt", "hi");
    addShareLinkToFileMock.mockImplementationOnce(((fileId: string) =>
      Promise.resolve({ id: fileId })) as never);
    getSharedLinkForFileMock.mockImplementationOnce(((fileId: string) =>
      Promise.resolve({ id: fileId })) as never);

    const reader = new Files({
      adapter: box({ ...baseOpts, publicByDefault: true }),
    });

    await expect(reader.url("a.txt")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("delete rethrows non-NotFound errors from resolveFileId", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    // Force the next getFolderItems used by resolveFileId to fail with 401.
    // First clear the cached file ID so resolveFileId actually walks.
    await files.delete("a.txt");
    getFolderItemsMock.mockImplementationOnce(() =>
      Promise.reject(apiError(401, "unauthorized"))
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("delete rethrows non-NotFound errors from deleteFileById", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    deleteFileByIdMock.mockImplementationOnce(() =>
      Promise.reject(apiError(403, "access_denied_insufficient_permissions"))
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("delete idempotently swallows a deleteFileById NotFound (out-of-band removal)", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    // Cached file ID exists; deletion via the SDK returns 404 because
    // someone else removed the file first. Adapter must return cleanly.
    deleteFileByIdMock.mockImplementationOnce(() =>
      Promise.reject(apiError(404, "not_found"))
    );
    await files.delete("a.txt");
  });

  test("mapBoxError on a plain Error returns Provider with the message preserved", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "hi");
    getFileByIdMock.mockImplementationOnce(() =>
      Promise.reject(new Error("boom"))
    );
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Provider");
    expect((err as FilesError).message).toBe("boom");
  });

  test("createFolder race recovery: Conflict + existing folder is reused", async () => {
    const files = new Files({ adapter: box(baseOpts) });

    // Make the next createFolder call reject with Conflict, but seed the
    // store as if the folder already exists (out-of-band create), so the
    // recovery path's findChildByName succeeds.
    const racedFolder: FakeFolder = {
      id: "raced",
      name: "raced",
      parentId: ROOT_ID,
      type: "folder",
    };

    createFolderMock.mockImplementationOnce(() => {
      // Land the folder in the store on the conflict path.
      store.set(racedFolder.id, racedFolder);

      return Promise.reject(apiError(409, "item_name_in_use"));
    });
    await files.upload("raced/a.txt", "hi");
    expect(
      [...store.values()].some(
        (it) =>
          it.type === "file" && it.name === "a.txt" && it.parentId === "raced"
      )
    ).toBe(true);
  });

  test("createFolder Conflict without a recoverable folder rethrows", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    // Conflict and no folder lands in store → recovery findChildByName
    // returns undefined, so the Conflict error rethrows.
    createFolderMock.mockImplementationOnce(() =>
      Promise.reject(apiError(409, "item_name_in_use"))
    );
    await expect(files.upload("raced/a.txt", "hi")).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("OAuth ensureReady seeds tokenStorage on first call only", async () => {
    const adapter = box({
      oauth: {
        clientId: "ci",
        clientSecret: "cs",
        refreshToken: "rt",
      },
    }) as unknown as { _authHandle: { ensureReady: () => Promise<void> } } & {
      raw: { auth: { tokenStorage: { get: () => Promise<unknown> } } };
    };

    await adapter._authHandle.ensureReady();
    const stored1 = await adapter.raw.auth.tokenStorage.get();
    expect(
      (stored1 as { refreshToken?: string } | undefined)?.refreshToken
    ).toBe("rt");
    // Re-calling does not re-store.
    await adapter._authHandle.ensureReady();
    const stored2 = await adapter.raw.auth.tokenStorage.get();
    expect(stored2).toBe(stored1);
  });

  describe("OAuth refresh-token rotation", () => {
    test("tokenStorage receives the rotated token, and a stored token outranks the seed", async () => {
      const { state, storage } = memoryStorage();
      const adapter = oauthAdapter(storage);
      await adapter._authHandle.ensureReady();
      expect(state.current?.refreshToken).toBe("rt-1");

      const { fetchMock, session } = tokenEndpoint();
      await adapter.raw.auth.refreshToken(session);
      expect(fetchMock.mock.calls[0]?.[0].data?.refresh_token).toBe("rt-1");
      // The rotated pair lands in the caller's storage, not just in memory.
      expect(state.current).toMatchObject({
        accessToken: "at-2",
        refreshToken: "rt-2",
      });

      // A restart (or a second instance) configured with the spent seed
      // keeps the stored, rotated token instead of overwriting it.
      const restarted = oauthAdapter(storage, "rt-1");
      await restarted._authHandle.ensureReady();
      expect(state.current?.refreshToken).toBe("rt-2");
      await restarted.raw.auth.refreshToken(session);
      expect(fetchMock.mock.calls[1]?.[0].data?.refresh_token).toBe("rt-2");
      expect(state.current?.refreshToken).toBe("rt-3");

      // Clearing the SDK's storage (a revoke/sign-out) clears the caller's.
      await restarted.raw.auth.tokenStorage.clear();
      expect(state.current).toBeUndefined();
    });

    test("concurrent refreshes share one exchange of the single-use token", async () => {
      const { state, storage } = memoryStorage();
      const adapter = oauthAdapter(storage);
      await adapter._authHandle.ensureReady();
      const { fetchMock, session } = tokenEndpoint();

      const tokens = await Promise.all(
        Array.from({ length: 5 }, () => adapter.raw.auth.refreshToken(session))
      );

      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(tokens.map((t) => t.refreshToken)).toEqual(
        Array.from({ length: 5 }, () => "rt-2")
      );
      // Settled exchanges aren't replayed: the next refresh exchanges afresh.
      await adapter.raw.auth.refreshToken(session);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(state.current?.refreshToken).toBe("rt-3");

      // A failed exchange rejects every waiter once, then the next call
      // retries.
      fetchMock.mockImplementationOnce(() => Promise.reject(new Error("boom")));

      const failed = await Promise.allSettled([
        adapter.raw.auth.refreshToken(session),
        adapter.raw.auth.refreshToken(session),
      ]);

      expect(failed.map((r) => r.status)).toEqual(["rejected", "rejected"]);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      await adapter.raw.auth.refreshToken(session);
      expect(fetchMock).toHaveBeenCalledTimes(4);
    });

    test("a failed seed (storage outage) is retried by the next call", async () => {
      const { state, storage } = memoryStorage();
      let failGet = true;

      const flaky = {
        ...storage,
        get: () => {
          if (failGet) {
            failGet = false;

            return Promise.reject(new Error("kv down"));
          }

          return storage.get();
        },
      };

      const adapter = oauthAdapter(flaky);
      await expect(adapter._authHandle.ensureReady()).rejects.toMatchObject({
        code: "Provider",
      });
      await adapter._authHandle.ensureReady();
      expect(state.current?.refreshToken).toBe("rt-1");
      expect(state.stores).toBe(1);
    });
  });

  test("download() from a key under a missing folder throws NotFound", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.download("never/seen.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("upload reuses a pre-existing folder during the walk", async () => {
    // Pre-seed an existing "shared" folder at the root so the walk hits
    // the "child found as folder" branch rather than createFolder.
    const sharedId = "id_shared";
    store.set(sharedId, {
      id: sharedId,
      name: "shared",
      parentId: ROOT_ID,
      type: "folder",
    });
    const files = new Files({ adapter: box(baseOpts) });
    createFolderMock.mockClear();
    await files.upload("shared/a.txt", "hi");
    // No folder needed to be created — "shared" already existed.
    expect(createFolderMock).not.toHaveBeenCalled();

    const file = [...store.values()].find(
      (it) => it.type === "file" && it.name === "a.txt"
    ) as FakeFile | undefined;

    expect(file?.parentId).toBe(sharedId);
  });

  test("upload re-uses a partially-walked folder cache on a deeper key", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("dir/a.txt", "1");
    createFolderMock.mockClear();
    // Same "dir" prefix, deeper leaf under a new subfolder — "dir" comes
    // from the partial-path cache, then "sub" is created fresh.
    await files.upload("dir/sub/b.txt", "2");
    expect(createFolderMock).toHaveBeenCalledTimes(1);
    expect(createFolderMock.mock.calls[0]?.[0]?.name).toBe("sub");
  });

  test("copy() rethrows underlying API errors", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("from.txt", "hi");
    copyFileMock.mockImplementationOnce(() =>
      Promise.reject(apiError(403, "access_denied_insufficient_permissions"))
    );
    await expect(files.copy("from.txt", "to.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("upload surfaces Provider when uploadFile returns no entries", async () => {
    uploadFileMock.mockImplementationOnce(() =>
      Promise.resolve({ entries: [] })
    );
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("a.txt", "hi")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("upload surfaces Provider when uploadFileVersion returns no entries", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("a.txt", "v1");
    uploadFileVersionMock.mockImplementationOnce(() =>
      Promise.resolve({ entries: [] })
    );
    await expect(files.upload("a.txt", "v2")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("splitKey throws on a key that is only slashes", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("///", "hi")).rejects.toMatchObject({
      code: "Invalid",
    });
  });

  test("createFolder that returns no id surfaces Provider", async () => {
    createFolderMock.mockImplementationOnce((() =>
      Promise.resolve({ name: "x", type: "folder" })) as never);
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("x/y.txt", "hi")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("publicBaseUrl url() does not require resolving the file (no API calls)", async () => {
    const files = new Files({
      adapter: box({
        ...baseOpts,
        publicBaseUrl: "https://cdn.example.com",
      }),
    });

    getFolderItemsMock.mockClear();
    const url = await files.url("never/seen.txt");
    expect(url).toBe("https://cdn.example.com/never/seen.txt");
    expect(getFolderItemsMock).not.toHaveBeenCalled();
  });

  test("mapBoxError returns Provider for null", () => {
    const err = mapBoxError(null);
    expect(err).toBeInstanceOf(FilesError);
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("Box error");
  });

  test("mapBoxError returns Provider for non-object primitives", () => {
    const err = mapBoxError("a string");
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("Box error");
  });

  test("mapBoxError classifies status 401 with non-mapped code as Unauthorized", () => {
    // Code is unknown to UNAUTH_CODES, so classification falls through to
    // the status-only branch (status === 401 → Unauthorized).
    const err = mapBoxError({
      message: "denied",
      responseInfo: { code: "some_unknown_code", statusCode: 401 },
    });

    expect(err.code).toBe("Unauthorized");
    expect(err.message).toBe("denied");
  });

  test("mapBoxError classifies status 403 with no code as Unauthorized", () => {
    const err = mapBoxError({
      message: "forbidden",
      responseInfo: { statusCode: 403 },
    });

    expect(err.code).toBe("Unauthorized");
  });

  test("mapBoxError classifies a real BoxApiError by the status in its message", () => {
    // The SDK's ESM build declares `responseInfo` as a class field, which
    // wipes the value the base constructor assigned — a real BoxApiError
    // arrives with only its `<status> <message>; Request ID: <id>` message.
    expect(sdkApiError(404).responseInfo).toBeUndefined();
    expect(mapBoxError(sdkApiError(404)).code).toBe("NotFound");
    expect(mapBoxError(sdkApiError(401)).code).toBe("Unauthorized");
    expect(mapBoxError(sdkApiError(409)).code).toBe("Conflict");
    expect(mapBoxError(sdkApiError(503)).code).toBe("Provider");
    expect(mapBoxError(sdkApiError(404)).message).toBe(
      '404 "Box says no"; Request ID: "r1"'
    );
    // Only a BoxApiError's message is read for a status.
    expect(mapBoxError(new Error("404 lookalike")).code).toBe("Provider");
    expect(
      mapBoxError(
        Object.assign(new Error("no status"), { name: "BoxApiError" })
      ).code
    ).toBe("Provider");
  });

  test("mapBoxError reads the raw code from the parsed body", () => {
    // Where `responseInfo` survives (the CJS build), the SDK has stored the
    // body's code JSON-encoded in `responseInfo.code`; the parsed body has
    // the raw one. A 400 `item_name_invalid` is classified by its code alone.
    const err = mapBoxError({
      message: '400 "Item name invalid"; Request ID: "r1"',
      responseInfo: {
        body: { code: "item_name_invalid", type: "error" },
        code: JSON.stringify("item_name_invalid"),
        statusCode: 400,
      },
    });

    expect(err.code).toBe("Conflict");
  });

  test("mapBoxError classifies a rejected OAuth grant as Unauthorized", () => {
    // Box's token endpoint answers a revoked refresh token or a bad client
    // secret with a 400 and an RFC 6749 `error`, not a Box `code`.
    for (const error of ["invalid_grant", "invalid_client"]) {
      const err = mapBoxError({
        message: "400 undefined",
        responseInfo: {
          body: { error, error_description: "Invalid refresh token" },
          statusCode: 400,
        },
      });

      expect(err.code).toBe("Unauthorized");
    }
  });

  test("mapBoxError passes existing FilesError through unchanged", () => {
    const original = new FilesError("Conflict", "boom");
    expect(mapBoxError(original)).toBe(original);
  });

  test("a key ending in a slash is refused, not aliased to the file before it", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("docs/notes", "keep");
    uploadFileMock.mockClear();

    for (const call of [
      () => files.upload("docs/notes/", "hi"),
      () => files.delete("docs/notes/"),
      () => files.head("docs/notes/"),
      () => files.copy("docs/notes", "docs/copy/"),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each refusal is asserted in turn
      await expect(call()).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/not a folder/u),
      });
    }

    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(await files.exists("docs/notes")).toBe(true);
    // A list prefix may still end in one.
    const listed = await files.list({ prefix: "docs/" });
    expect(listed.items.map((item) => item.key)).toEqual(["docs/notes"]);
  });

  test("download of a file without an extension uses octet-stream", async () => {
    // inferTypeFromName: no `.` in the name → falls back to octet-stream.
    const files = new Files({ adapter: box(baseOpts) });
    await files.upload("README", "hi");
    stubFetchToServeStore();
    const f = await files.download("README");
    expect(f.type).toBe("application/octet-stream");
  });

  test("upload from a fresh adapter reuses an existing file by name (cache miss path)", async () => {
    // First adapter primes the store; second adapter has an empty fileIdCache,
    // so findChildByName re-discovers the existing file and the upload routes
    // through uploadFileVersion (the existing.type === "file" branch).
    const filesA = new Files({ adapter: box(baseOpts) });
    await filesA.upload("shared.txt", "v1");
    uploadFileMock.mockClear();
    uploadFileVersionMock.mockClear();

    const filesB = new Files({ adapter: box(baseOpts) });
    await filesB.upload("shared.txt", "v2");
    expect(uploadFileMock).not.toHaveBeenCalled();
    expect(uploadFileVersionMock).toHaveBeenCalledTimes(1);

    const file = [...store.values()].find(
      (it) => it.type === "file" && it.name === "shared.txt"
    ) as FakeFile | undefined;

    expect(file?.bytes.toString("utf-8")).toBe("v2");
  });

  test("upload throws Conflict when the leaf name is taken by a non-file", async () => {
    // Pre-seed a *folder* named "collide.txt" under the root, then attempt
    // to upload a file with the same key — resolveExistingFileForUpload
    // must reject with Conflict.
    const collideId = newId();
    store.set(collideId, {
      id: collideId,
      name: "collide.txt",
      parentId: ROOT_ID,
      type: "folder",
    });
    const files = new Files({ adapter: box(baseOpts) });
    await expect(files.upload("collide.txt", "hi")).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  describe("stale cached ids (another process re-created the key)", () => {
    test("head/exists/download/url re-resolve instead of reporting NotFound", async () => {
      stubFetchToServeStore();
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "old");
      // Each read re-resolves, which refreshes the cache — so re-create the
      // key elsewhere before every one.
      await recreateElsewhere("a.txt", "newer");
      await expect(files.exists("a.txt")).resolves.toBe(true);
      await recreateElsewhere("a.txt", "newer");
      expect(await sizeOf(files, "a.txt")).toBe(5);
      await recreateElsewhere("a.txt", "newer");
      expect(await textOf(files, "a.txt")).toBe("newer");
      await recreateElsewhere("a.txt", "newer");
      const before = getDownloadFileUrlMock.mock.calls.length;
      await expect(files.url("a.txt")).resolves.toMatch(/dl\.box\.test/u);
      expect(getDownloadFileUrlMock.mock.calls.length - before).toBe(2);
    });

    test("upload writes a new file instead of failing on the dead id", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "old");

      for (const [id, item] of store) {
        if (item.type === "file") {
          store.delete(id);
        }
      }

      await files.upload("a.txt", "again");
      expect(uploadFileVersionMock).toHaveBeenCalledTimes(1);
      expect(uploadFileMock).toHaveBeenCalledTimes(2);
      expect(await sizeOf(files, "a.txt")).toBe(5);
    });

    test("delete removes the live file, not just the dead id", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "old");
      await recreateElsewhere("a.txt", "newer");
      await files.delete("a.txt");
      await expect(files.exists("a.txt")).resolves.toBe(false);
      expect([...store.values()].some((item) => item.type === "file")).toBe(
        false
      );
    });

    test("a stale cached folder id is re-walked for uploads and listings", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("docs/a.txt", "a");

      // Another process removes and re-creates the folder (new id).
      for (const id of store.keys()) {
        if (id !== ROOT_ID) {
          store.delete(id);
        }
      }

      await new Files({ adapter: box(baseOpts) }).upload("docs/b.txt", "b");
      const listed = await files.list({ prefix: "docs/" });
      expect(listed.items.map((item) => item.key)).toEqual(["docs/b.txt"]);
      await files.upload("docs/c.txt", "c");
      expect(await sizeOf(files, "docs/c.txt")).toBe(1);
    });

    test("a stale cached parent is re-walked for a key in a folder never cached", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("docs/a.txt", "a");

      for (const id of store.keys()) {
        if (id !== ROOT_ID) {
          store.delete(id);
        }
      }

      await new Files({ adapter: box(baseOpts) }).upload("docs/b.txt", "b");
      // "docs" is cached (stale) but "docs/sub" never was; the walk 404s on
      // the dead "docs" id, both levels are evicted, and the retry succeeds.
      await files.upload("docs/sub/c.txt", "c");
      expect(await sizeOf(files, "docs/sub/c.txt")).toBe(1);
    });

    test("copy re-resolves a stale source id", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "old");
      await recreateElsewhere("a.txt", "newer");
      await files.copy("a.txt", "b.txt");
      expect(await sizeOf(files, "b.txt")).toBe(5);
    });

    test("a plain miss under a cached folder is not retried", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("docs/a.txt", "a");
      getFolderItemsMock.mockClear();
      await expect(files.exists("docs/missing.txt")).resolves.toBe(false);
      expect(getFolderItemsMock).toHaveBeenCalledTimes(1);
    });
  });

  describe("copy onto an existing destination", () => {
    test("replaces an existing file, like every other adapter", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("from.txt", "new");
      await files.upload("to.txt", "older");

      const oldId = [...store.values()].find(
        (item) => item.type === "file" && item.name === "to.txt"
      )?.id as string;

      await files.copy("from.txt", "to.txt");
      expect(deleteFileByIdMock.mock.calls).toEqual([[oldId]]);
      expect(await sizeOf(files, "to.txt")).toBe(3);
      // move falls back to copy + delete, so it overwrites too.
      await files.upload("third.txt", "third!");
      await files.move("third.txt", "to.txt");
      expect(await sizeOf(files, "to.txt")).toBe(6);
      await expect(files.exists("third.txt")).resolves.toBe(false);
    });

    test("a folder at the destination stays a Conflict", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("from.txt", "new");
      await files.upload("photos/a.jpg", "a");
      await expect(files.copy("from.txt", "photos")).rejects.toMatchObject({
        code: "Conflict",
      });
      expect(deleteFileByIdMock).not.toHaveBeenCalled();
    });

    test("copying a file onto itself stays a Conflict and deletes nothing", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "a");
      await expect(files.copy("a.txt", "a.txt")).rejects.toMatchObject({
        code: "Conflict",
      });
      expect(deleteFileByIdMock).not.toHaveBeenCalled();
      await expect(files.exists("a.txt")).resolves.toBe(true);
    });

    test("a conflict with nothing found by name is rethrown", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("from.txt", "new");
      copyFileMock.mockImplementationOnce(() =>
        Promise.reject(apiError(409, "item_name_in_use"))
      );
      await expect(files.copy("from.txt", "to.txt")).rejects.toMatchObject({
        code: "Conflict",
      });
      expect(deleteFileByIdMock).not.toHaveBeenCalled();
    });
  });

  describe("signal forwarding", () => {
    test("buffer download forwards the signal to fetch", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "hi");
      const sink: { signal?: AbortSignal } = {};
      stubFetchCapturing(sink);
      const { signal } = new AbortController();
      await files.download("a.txt", { signal });
      expect(sink.signal).toBe(signal);
    });

    test("stream download forwards the signal to fetch", async () => {
      const files = new Files({ adapter: box(baseOpts) });
      await files.upload("a.txt", "hi");
      const sink: { signal?: AbortSignal } = {};
      stubFetchCapturing(sink);
      const { signal } = new AbortController();
      await files.download("a.txt", { as: "stream", signal });
      expect(sink.signal).toBe(signal);
    });
  });
});

describe("box resumable uploads (in-process)", () => {
  test("fresh upload buffers chunks and uploads once on complete", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const control = new UploadControl();

    const result = await files.upload("big.bin", "abcdefghijkl", {
      control,
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(control.status).toBe("completed");
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    expect(control.session?.provider).toBe("box");
    // result.size is the byte count the mock read off the assembled upload —
    // 12 confirms all chunks were buffered and sent in the single call.
  });

  test("pause holds the upload, resume finishes it", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const control = new UploadControl();
    let paused = false;

    const promise = files.upload("p.bin", new Uint8Array(12).fill(7), {
      control,
      multipart: { concurrency: 1, partSize: 4 },
      onProgress: ({ loaded }) => {
        if (loaded === 4 && !paused) {
          paused = true;
          control.pause();
        }
      },
    });

    await delay(0);
    await delay(0);
    expect(control.status).toBe("paused");
    expect(uploadFileMock).not.toHaveBeenCalled();
    control.resume();
    const result = await promise;
    expect(result.size).toBe(12);
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
  });

  test("abort discards the buffered upload without uploading", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("a.bin", new Uint8Array(12).fill(9), {
      control,
      multipart: { concurrency: 1, partSize: 4 },
      onProgress: ({ loaded }) => {
        if (loaded === 4 && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(control.status).toBe("aborted");
    expect(uploadFileMock).not.toHaveBeenCalled();
  });

  test("a failed final upload keeps the buffered body so the retry can finish it", async () => {
    // The orchestrator retries complete(); the first attempt's transient
    // failure must not drop the buffered chunks.
    const driver = box(baseOpts).resumableUpload?.(
      "retry.bin",
      {}
    ) as OffsetResumableDriver;

    await driver.begin({ contentType: "text/plain", total: 5 });
    await driver.uploadAt({
      data: new TextEncoder().encode("hello"),
      isLast: true,
      offset: 0,
      total: 5,
    });
    uploadFileMock.mockImplementationOnce(() =>
      Promise.reject(apiError(503, "unavailable", "try again"))
    );
    await expect(driver.complete([])).rejects.toMatchObject({
      code: "Provider",
    });
    await expect(driver.complete([])).resolves.toMatchObject({
      key: "retry.bin",
      size: 5,
    });
    // Once it lands the session is gone.
    await expect(
      Promise.resolve().then(() => driver.probe())
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("a token can't be resumed in a different instance", async () => {
    const files = new Files({ adapter: box(baseOpts) });

    const token: ResumableUploadSession = {
      contentType: "text/plain",
      key: "x.bin",
      provider: "box",
      uploadId: "box-1",
    };

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/in-process only/u),
    });
  });

  test("a token for another key can't be resumed", async () => {
    const files = new Files({ adapter: box(baseOpts) });

    const token: ResumableUploadSession = {
      contentType: "text/plain",
      key: "x.bin",
      provider: "box",
      uploadId: "box-1",
    };

    await expect(
      files.upload("y.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });

  test("metadata is rejected", async () => {
    const files = new Files({ adapter: box(baseOpts) });
    await expect(
      files.upload("m.bin", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
  });

  test("resuming a non-box token throws", async () => {
    const files = new Files({ adapter: box(baseOpts) });

    const token = {
      bucket: "b",
      key: "x.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });
});
