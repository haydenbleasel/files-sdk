import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import { GoogleAuth, OAuth2Client } from "google-auth-library";
import type { JWT } from "google-auth-library";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";

const reqOptsOf = (m: { mock: { calls: unknown[][] } }) =>
  m.mock.calls.at(-1)?.[1] as { signal?: AbortSignal } | undefined;

interface FakeFile {
  id: string;
  name: string;
  size?: string;
  mimeType?: string;
  md5Checksum?: string;
  modifiedTime?: string;
  appProperties?: Record<string, string>;
  parents?: string[];
  trashed?: boolean;
}

const STABLE_MODIFIED = "2024-01-02T03:04:05.000Z";
const STABLE_MODIFIED_MS = new Date(STABLE_MODIFIED).getTime();
const OCTET = "application/octet-stream";

let store: Map<string, FakeFile>;

// The media bytes each `files.create` received, by the file id it minted.
let uploadedBytes: Map<string, Buffer>;
let nextId = 0;

const newId = (): string => {
  nextId += 1;

  return `id-${nextId}`;
};

// Per-call lookup mocks. Tests can override the impl per-test via .mockImpl().
const filesCreateMock = mock(async (params: unknown) => {
  const p = params as {
    requestBody: {
      name: string;
      parents?: string[];
      appProperties?: Record<string, string>;
      mimeType?: string;
    };
    media?: { body: Readable; mimeType?: string };
  };

  // Drain the media so tests can inspect uploaded bytes if needed.
  const chunks: Buffer[] = [];

  if (p.media?.body) {
    for await (const chunk of p.media.body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
  }

  const bytes = Buffer.concat(chunks);
  const size = bytes.byteLength;
  const id = newId();
  uploadedBytes.set(id, bytes);

  const file: FakeFile = {
    appProperties: p.requestBody.appProperties,
    id,
    md5Checksum: `etag-${id}`,
    mimeType: p.requestBody.mimeType,
    modifiedTime: STABLE_MODIFIED,
    name: p.requestBody.name,
    parents: p.requestBody.parents,
    size: String(size),
  };

  store.set(id, file);

  return { data: file };
});

const filesUpdateMock = mock(async (params: unknown) => {
  const p = params as {
    fileId: string;
    requestBody: {
      name: string;
      parents?: string[];
      appProperties?: Record<string, string>;
      mimeType?: string;
    };
    media?: { body: Readable; mimeType?: string };
  };

  const existing = store.get(p.fileId);

  if (!existing) {
    throw Object.assign(new Error("Not Found"), { code: 404 });
  }

  if (p.requestBody.parents) {
    throw Object.assign(
      new Error(
        "The parents field is not directly writable in update requests."
      ),
      { code: 403 }
    );
  }

  let size = 0;

  if (p.media?.body) {
    for await (const chunk of p.media.body as AsyncIterable<Buffer>) {
      size += (chunk as Buffer).byteLength ?? 0;
    }
  }

  // Drive MERGES appProperties on update: existing keys survive unless the
  // request sends them as `null`, which clears them.
  const mergedProps: Record<string, string> = { ...existing.appProperties };

  for (const [k, v] of Object.entries(
    (p.requestBody.appProperties ?? {}) as Record<string, string | null>
  )) {
    if (v === null) {
      Reflect.deleteProperty(mergedProps, k);
    } else {
      mergedProps[k] = v;
    }
  }

  const file: FakeFile = {
    ...existing,
    appProperties: mergedProps,
    md5Checksum: `etag-${existing.id}-${size}`,
    mimeType: p.requestBody.mimeType ?? existing.mimeType,
    modifiedTime: STABLE_MODIFIED,
    name: p.requestBody.name ?? existing.name,
    size: String(size),
  };

  store.set(existing.id, file);

  return { data: file };
});

const filesListMock = mock((params: unknown) => {
  const p = params as { q?: string; pageSize?: number; pageToken?: string };
  const q = p.q ?? "";
  let matches: FakeFile[] = [...store.values()];

  // Very small subset of Drive's q syntax for the tests:
  // 1) `appProperties has { key='K' and value='V' } and trashed=false`
  // 2) `'<folderId>' in parents and trashed=false`
  const propMatch =
    /appProperties has \{ key='(?<key>[^']+)' and value='(?<value>[^']*(?:\\'[^']*)*)' \}/u.exec(
      q
    );

  if (propMatch) {
    const [, wantKey = "", rawValue = ""] = propMatch;
    const wantValue = rawValue.replaceAll("\\'", "'").replaceAll("\\\\", "\\");
    matches = matches.filter(
      (f) => (f.appProperties ?? {})[wantKey] === wantValue
    );
  }

  const parentsMatch = /'(?<parent>[^']+)' in parents/u.exec(q);

  if (parentsMatch) {
    const [, wantParent = ""] = parentsMatch;
    matches = matches.filter((f) => (f.parents ?? []).includes(wantParent));
  }

  if (q.includes("trashed=false")) {
    matches = matches.filter((f) => !f.trashed);
  }

  return Promise.resolve({ data: { files: matches } });
});

const fakeFilesGet = (params: unknown, requestOpts?: unknown) => {
  const p = params as { fileId: string; alt?: string };
  const file = store.get(p.fileId);

  if (!file) {
    throw Object.assign(new Error("Not Found"), { code: 404 });
  }

  if (p.alt === "media") {
    const opts = requestOpts as
      | { responseType?: string; headers?: Record<string, string> }
      | undefined;

    const rangeHeader = opts?.headers?.Range;
    const full = Buffer.from(`body-${file.id}`);
    let body = full;

    if (rangeHeader) {
      const m = /bytes=(?<start>\d+)-(?<end>\d*)/u.exec(rangeHeader);
      const start = Number(m?.[1] ?? 0);
      const end = m?.[2] ? Number(m[2]) : full.length - 1;
      body = full.subarray(start, end + 1);
    }

    // A ranged request gets 206 Partial Content, matching real Drive.
    const status = rangeHeader ? 206 : 200;

    if (opts?.responseType === "stream") {
      return Promise.resolve({ data: Readable.from(body), status });
    }

    return Promise.resolve({
      data: body.buffer.slice(
        body.byteOffset,
        body.byteOffset + body.byteLength
      ),
      status,
    });
  }

  return Promise.resolve({ data: file });
};

const filesGetMock = mock(fakeFilesGet);

const filesDeleteMock = mock((params: unknown) => {
  const p = params as { fileId: string };

  if (!store.has(p.fileId)) {
    throw Object.assign(new Error("Not Found"), { code: 404 });
  }

  store.delete(p.fileId);

  return Promise.resolve({ data: undefined });
});

const filesCopyMock = mock((params: unknown) => {
  const p = params as {
    fileId: string;
    requestBody: {
      name: string;
      parents?: string[];
      appProperties?: Record<string, string>;
    };
  };

  const src = store.get(p.fileId);

  if (!src) {
    throw Object.assign(new Error("Not Found"), { code: 404 });
  }

  const id = newId();

  const file: FakeFile = {
    appProperties: p.requestBody.appProperties,
    id,
    md5Checksum: src.md5Checksum,
    mimeType: src.mimeType,
    modifiedTime: STABLE_MODIFIED,
    name: p.requestBody.name,
    parents: p.requestBody.parents,
    size: src.size,
  };

  store.set(id, file);

  return Promise.resolve({ data: file });
});

const permissionsCreateMock = mock((_params: unknown) =>
  Promise.resolve({ data: { id: "perm-1" } })
);

const fakeDriveClient = {
  files: {
    copy: filesCopyMock,
    create: filesCreateMock,
    delete: filesDeleteMock,
    get: filesGetMock,
    list: filesListMock,
    update: filesUpdateMock,
  },
  permissions: { create: permissionsCreateMock },
};

const driveFactoryMock = mock((_opts?: unknown) => fakeDriveClient);

// The auth handle the adapter last passed to the `drive()` factory.
const lastDriveAuth = (): unknown => {
  const factoryOpts = driveFactoryMock.mock.calls.at(-1)?.[0] as
    | { auth?: unknown }
    | undefined;

  return factoryOpts?.auth;
};

mock.module("@googleapis/drive", () => ({
  drive: driveFactoryMock,
}));

// The adapter builds real google-auth-library clients; only token minting is
// stubbed so resumable sessions stay offline. Don't `mock.module` the library:
// @google-cloud/storage (gcs, firebase-storage) shares the hoisted copy, and
// the fake would leak into their test files.
const ACCESS_TOKEN = "test-access-token";

const jwtTokenSpy = spyOn(
  OAuth2Client.prototype,
  "getAccessToken"
).mockImplementation(() => Promise.resolve({ token: ACCESS_TOKEN }));

const googleAuthTokenSpy = spyOn(
  GoogleAuth.prototype,
  "getAccessToken"
).mockImplementation(() => Promise.resolve(ACCESS_TOKEN));

afterAll(() => {
  jwtTokenSpy.mockRestore();
  googleAuthTokenSpy.mockRestore();
});

const { googleDrive, mapDriveError } =
  await import("../src/google-drive/index.js");

const baseOpts = {
  credentials: { client_email: "svc@example.iam", private_key: "k" },
  rootFolderId: "rootX",
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  store = new Map();
  uploadedBytes = new Map();
  nextId = 0;
  filesCreateMock.mockClear();
  filesUpdateMock.mockClear();
  filesListMock.mockClear();
  filesGetMock.mockClear();
  filesDeleteMock.mockClear();
  filesCopyMock.mockClear();
  permissionsCreateMock.mockClear();
  driveFactoryMock.mockClear();
  globalThis.fetch = ((_input: string | URL | Request, _init?: RequestInit) =>
    Promise.resolve(
      new Response(null, {
        headers: {
          Location:
            "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
        },
        status: 200,
      })
    )) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// A gaxios-shaped failure: googleapis puts the HTTP status on `code`.
const driveFailure = (code: number, message: string): Error =>
  Object.assign(new Error(message), { code });

const restoreEnv = (key: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, key);
  } else {
    process.env[key] = value;
  }
};

const loginRequired = () => Promise.reject(driveFailure(401, "Login Required"));

// Run `fn` while `files.get` answers alt=media buffer reads with `payload`
// (metadata reads still go to the fake).
const withMediaPayload = (payload: unknown, fn: () => Promise<void>) =>
  filesGetMock.withImplementation(
    (params, requestOpts) =>
      (params as { alt?: string }).alt === "media"
        ? Promise.resolve({ data: payload as never, status: 200 })
        : fakeFilesGet(params, requestOpts),
    fn
  );

const createdMedia = () => {
  const args = filesCreateMock.mock.calls.at(-1)?.[0] as {
    media: { mimeType: string };
    requestBody: { appProperties: Record<string, string>; mimeType: string };
  };

  return {
    bytes: [...(uploadedBytes.get("id-1") ?? [])],
    mediaType: args.media.mimeType,
    storedType: args.requestBody.appProperties.fsdkContentType,
  };
};

describe("google-drive adapter", () => {
  test("missing auth throws at construction", () => {
    expect(() => googleDrive({} as never)).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/missing auth/iu),
      })
    );
  });

  test("env-var fallback uses GOOGLE_DRIVE_CLIENT_EMAIL + GOOGLE_DRIVE_PRIVATE_KEY", () => {
    const prevEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL;
    const prevKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY;
    process.env.GOOGLE_DRIVE_CLIENT_EMAIL = "env-svc@example.iam";
    process.env.GOOGLE_DRIVE_PRIVATE_KEY = "env-key";

    try {
      const adapter = googleDrive();
      expect(adapter.rootFolderId).toBe("root");
    } finally {
      restoreEnv("GOOGLE_DRIVE_CLIENT_EMAIL", prevEmail);
      restoreEnv("GOOGLE_DRIVE_PRIVATE_KEY", prevKey);
    }
  });

  test("env GOOGLE_DRIVE_PRIVATE_KEY has literal \\n escapes restored to newlines", () => {
    const prevEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL;
    const prevKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY;
    process.env.GOOGLE_DRIVE_CLIENT_EMAIL = "env-svc@example.iam";
    process.env.GOOGLE_DRIVE_PRIVATE_KEY =
      "-----BEGIN PRIVATE KEY-----\\nabc\\n-----END PRIVATE KEY-----\\n";

    try {
      googleDrive();

      const factoryOpts = driveFactoryMock.mock.calls.at(-1)?.[0] as {
        auth: JWT;
      };

      expect(factoryOpts.auth.key).toBe(
        "-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\n"
      );
    } finally {
      restoreEnv("GOOGLE_DRIVE_CLIENT_EMAIL", prevEmail);
      restoreEnv("GOOGLE_DRIVE_PRIVATE_KEY", prevKey);
    }
  });

  test("env-var fallback uses GOOGLE_DRIVE_KEY_FILE", () => {
    const prevFile = process.env.GOOGLE_DRIVE_KEY_FILE;
    process.env.GOOGLE_DRIVE_KEY_FILE = "/tmp/sa.json";

    try {
      expect(() => googleDrive()).not.toThrow();
    } finally {
      restoreEnv("GOOGLE_DRIVE_KEY_FILE", prevFile);
    }
  });

  test("env GOOGLE_DRIVE_ID populates driveId and rootFolderId by default", () => {
    const prevEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL;
    const prevKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY;
    const prevId = process.env.GOOGLE_DRIVE_ID;
    process.env.GOOGLE_DRIVE_CLIENT_EMAIL = "env-svc@example.iam";
    process.env.GOOGLE_DRIVE_PRIVATE_KEY = "env-key";
    process.env.GOOGLE_DRIVE_ID = "shared-drive-123";

    try {
      const adapter = googleDrive();
      expect(adapter.rootFolderId).toBe("shared-drive-123");
    } finally {
      restoreEnv("GOOGLE_DRIVE_CLIENT_EMAIL", prevEmail);
      restoreEnv("GOOGLE_DRIVE_PRIVATE_KEY", prevKey);
      restoreEnv("GOOGLE_DRIVE_ID", prevId);
    }
  });

  test("env GOOGLE_DRIVE_ROOT_FOLDER_ID overrides the driveId fallback", () => {
    const prevEmail = process.env.GOOGLE_DRIVE_CLIENT_EMAIL;
    const prevKey = process.env.GOOGLE_DRIVE_PRIVATE_KEY;
    const prevId = process.env.GOOGLE_DRIVE_ID;
    const prevRoot = process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID;
    process.env.GOOGLE_DRIVE_CLIENT_EMAIL = "env-svc@example.iam";
    process.env.GOOGLE_DRIVE_PRIVATE_KEY = "env-key";
    process.env.GOOGLE_DRIVE_ID = "shared-drive-123";
    process.env.GOOGLE_DRIVE_ROOT_FOLDER_ID = "folder-abc";

    try {
      const adapter = googleDrive();
      expect(adapter.rootFolderId).toBe("folder-abc");
    } finally {
      restoreEnv("GOOGLE_DRIVE_CLIENT_EMAIL", prevEmail);
      restoreEnv("GOOGLE_DRIVE_PRIVATE_KEY", prevKey);
      restoreEnv("GOOGLE_DRIVE_ID", prevId);
      restoreEnv("GOOGLE_DRIVE_ROOT_FOLDER_ID", prevRoot);
    }
  });

  test("keyFilename builds a GoogleAuth that impersonates the subject and mints session tokens", async () => {
    const adapter = googleDrive({
      keyFilename: "/tmp/sa.json",
      rootFolderId: "rootX",
      subject: "user@example.com",
    });

    const auth = lastDriveAuth();
    expect(auth).toBeInstanceOf(GoogleAuth);

    const internals = auth as unknown as {
      clientOptions: { subject?: string };
      keyFilename: string;
      scopes: string[];
    };

    expect(internals.keyFilename).toBe("/tmp/sa.json");
    expect(internals.clientOptions).toEqual({ subject: "user@example.com" });
    expect(internals.scopes).toEqual(["https://www.googleapis.com/auth/drive"]);

    // GoogleAuth#getAccessToken resolves a bare string; the session POST
    // still carries it as the bearer token.
    const authorizations: (string | null)[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      authorizations.push(new Headers(init?.headers).get("Authorization"));

      return Promise.resolve(
        new Response(null, {
          headers: {
            Location:
              "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=kf",
          },
          status: 200,
        })
      );
    }) as typeof fetch;
    await new Files({ adapter }).signedUploadUrl("a.txt", { expiresIn: 60 });
    expect(authorizations).toEqual([`Bearer ${ACCESS_TOKEN}`]);
  });

  test("oauth builds an OAuth2Client holding the client and refresh token", () => {
    const adapter = googleDrive({
      oauth: {
        clientId: "client-id",
        clientSecret: "client-secret",
        refreshToken: "refresh-token",
      },
      rootFolderId: "rootX",
    });

    const auth = lastDriveAuth() as OAuth2Client;
    expect(auth).toBeInstanceOf(OAuth2Client);
    expect(auth.credentials).toEqual({ refresh_token: "refresh-token" });

    const internals = auth as unknown as {
      _clientId: string;
      _clientSecret: string;
    };

    expect(internals._clientId).toBe("client-id");
    expect(internals._clientSecret).toBe("client-secret");
    // An auth handle is available, so resumable sessions can be opened.
    expect(new Files({ adapter }).capabilities.resumable).toBe(true);
  });

  test("upload sets fsdkKey, returns size+etag, caches fileId", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const result = await files.upload("docs/a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    expect(result.etag).toBe("etag-id-1");
    expect(filesCreateMock).toHaveBeenCalledTimes(1);

    const createArgs = filesCreateMock.mock.calls[0]?.[0] as {
      requestBody: { appProperties: Record<string, string>; name: string };
    };

    expect(createArgs.requestBody.appProperties.fsdkKey).toBe("docs/a.txt");
    expect(createArgs.requestBody.appProperties.fsdkContentType).toBe(
      "text/plain"
    );
    expect(createArgs.requestBody.name).toBe("a.txt");

    // Subsequent head() should hit cache: zero extra files.list calls.
    const before = filesListMock.mock.calls.length;
    await files.head("docs/a.txt");
    expect(filesListMock.mock.calls.length).toBe(before);
  });

  test("overwriting a key replaces its metadata instead of merging (stale keys nulled)", async () => {
    // Drive merges appProperties on update, so the adapter must send `null`
    // for every previous key the new upload doesn't set — otherwise
    // `{ a: "1" }` then `{ b: "2" }` reads back as `{ a: "1", b: "2" }`
    // while every other adapter yields `{ b: "2" }`.
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "v1", { metadata: { a: "1" } });
    await files.upload("a.txt", "v2", { metadata: { b: "2" } });

    const args = filesUpdateMock.mock.calls.at(-1)?.[0] as {
      requestBody: { appProperties: Record<string, string | null> };
    };

    expect(args.requestBody.appProperties.a).toBeNull();
    expect(args.requestBody.appProperties.b).toBe("2");
    expect(args.requestBody.appProperties.fsdkKey).toBe("a.txt");
    const meta = await files.head("a.txt");
    expect(meta.metadata).toEqual({ b: "2" });
  });

  test("upload rejects reserved fsdk* metadata keys", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { metadata: { fsdkInjected: "bad" } })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/reserved/iu),
    });
  });

  test("upload with publicByDefault grants anyone-reader permission", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hello");
    expect(permissionsCreateMock).toHaveBeenCalledTimes(1);

    const args = permissionsCreateMock.mock.calls[0]?.[0] as {
      requestBody: { role: string; type: string };
    };

    expect(args.requestBody).toEqual({ role: "reader", type: "anyone" });
  });

  test.each([
    ["a Uint8Array window", new Uint8Array([0, 1, 2, 3, 4]).subarray(1, 4)],
    ["an ArrayBuffer", Uint8Array.of(1, 2, 3).buffer],
    [
      "a DataView window",
      new DataView(Uint8Array.of(9, 1, 2, 3, 9).buffer, 1, 3),
    ],
  ] as const)(
    "upload sends %s body as exactly its bytes, typed as octet-stream",
    async (_label, body) => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      const result = await files.upload("bin/x", body);
      expect(result).toMatchObject({ contentType: OCTET, size: 3 });
      // Only the viewed window reaches Drive, not the whole backing buffer.
      expect(createdMedia()).toEqual({
        bytes: [1, 2, 3],
        mediaType: OCTET,
        storedType: OCTET,
      });
    }
  );

  test.each([
    ["the Blob's own type", "image/png", undefined, "image/png"],
    ["octet-stream for an untyped Blob", "", undefined, OCTET],
    [
      "an explicit contentType over the Blob's type",
      "image/png",
      "image/webp",
      "image/webp",
    ],
  ] as const)(
    "upload reads a Blob's bytes and types it with %s",
    async (_label, blobType, contentType, expected) => {
      const files = new Files({ adapter: googleDrive(baseOpts) });

      const result = await files.upload(
        "img/a",
        new Blob(["png-bytes"], { type: blobType }),
        contentType ? { contentType } : undefined
      );

      expect(result).toMatchObject({ contentType: expected, size: 9 });
      expect(createdMedia()).toEqual({
        bytes: [...Buffer.from("png-bytes")],
        mediaType: expected,
        storedType: expected,
      });
    }
  );

  test("upload streams a ReadableStream body and takes its size from Drive", async () => {
    const encoder = new TextEncoder();

    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode("hello "));
        controller.enqueue(encoder.encode("world"));
        controller.close();
      },
    });

    const files = new Files({ adapter: googleDrive(baseOpts) });
    const result = await files.upload("s.txt", body);
    // No length is known up front, so the size is Drive's stored size.
    expect(result).toMatchObject({ contentType: OCTET, size: 11 });
    const media = createdMedia();
    expect(Buffer.from(media.bytes).toString()).toBe("hello world");
    expect(media.mediaType).toBe(OCTET);
  });

  test("the fileId cache evicts its least recently used key past fileIdCacheSize", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, fileIdCacheSize: 2 }),
    });

    await files.upload("a.txt", "a");
    await files.upload("b.txt", "b");
    // Touching a.txt makes b.txt the least recently used entry, so caching
    // c.txt evicts b.txt.
    await files.head("a.txt");
    await files.upload("c.txt", "c");

    const listCallsFor = async (key: string): Promise<number> => {
      const before = filesListMock.mock.calls.length;
      await files.head(key);

      return filesListMock.mock.calls.length - before;
    };

    expect(await listCallsFor("a.txt")).toBe(0);
    expect(await listCallsFor("c.txt")).toBe(0);
    expect(await listCallsFor("b.txt")).toBe(1);
  });

  test("download (buffer) returns bytes and metadata", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("body-id-1");
    expect(f.etag).toBe("etag-id-1");
    expect(f.lastModified).toBe(STABLE_MODIFIED_MS);
  });

  test("download (stream) returns a web stream", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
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

    expect(total).toBe("body-id-1".length);
  });

  test("download (buffer) with a range sends a Range header and returns the slice", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "0123456789");
    const f = await files.download("a.txt", { range: { end: 3, start: 0 } });
    // Synthetic body is `body-<id>`; bytes 0..3 inclusive → "body".
    expect(await f.text()).toBe("body");
    expect(f.size).toBe(4);
  });

  test("a stream download whose range is ignored drops the transfer", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await files.upload("a.txt", "0123456789");
    const whole = Readable.from([Buffer.from("0123456789")]);
    filesGetMock.mockImplementation((params, opts) =>
      (params as { alt?: string }).alt === "media"
        ? Promise.resolve({ data: whole, status: 200 })
        : fakeFilesGet(params, opts)
    );

    try {
      await expect(
        files.download("a.txt", { as: "stream", range: { end: 1, start: 0 } })
      ).rejects.toThrow(/ignored the requested byte range/u);
      expect(whole.destroyed).toBe(true);
    } finally {
      filesGetMock.mockImplementation(fakeFilesGet);
    }
  });

  test("a 416 is Invalid: the range starts past the end", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await files.upload("a.txt", "hi");

    filesGetMock.mockImplementation(() => {
      throw Object.assign(new Error("Request range not satisfiable"), {
        code: 416,
      });
    });

    try {
      await expect(
        files.download("a.txt", { range: { start: 2 } })
      ).rejects.toMatchObject({ code: "Invalid" });
    } finally {
      filesGetMock.mockImplementation(fakeFilesGet);
    }
  });

  test("download (stream) with a range reports the slice length from metadata", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "0123456789");

    const f = await files.download("a.txt", {
      as: "stream",
      range: { start: 7 },
    });

    // Metadata size is 10 (the uploaded bytes), so bytes 7..EOF → 3.
    expect(f.size).toBe(3);
  });

  test.each([
    ["a Node Buffer", Buffer.from("payload")],
    [
      "a non-byte ArrayBufferView",
      new DataView(new TextEncoder().encode("[payload]").buffer, 1, 7),
    ],
    ["text from a custom transport", "payload"],
  ] as const)(
    "download (buffer) reads the media payload as %s",
    async (_label, payload) => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      await files.upload("a.txt", "hi");
      await withMediaPayload(payload, async () => {
        const f = await files.download("a.txt");
        expect(await f.text()).toBe("payload");
        expect(f.size).toBe(7);
      });
    }
  );

  test("download (buffer) refuses an unrecognised media payload as a Provider error", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await files.upload("a.txt", "hi");
    await withMediaPayload({ unexpected: true }, async () => {
      await expect(files.download("a.txt")).rejects.toMatchObject({
        code: "Provider",
        message: "google-drive: unexpected response payload shape",
      });
    });
  });

  test("head returns plain metadata without touching the body", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const f = await files.head("a.txt");
    expect(f.key).toBe("a.txt");
    expect(f.contentType).toBe("text/plain");
    expect(f.etag).toBe("etag-id-1");
    expect("text" in f).toBe(false);

    // No alt=media request — only metadata.
    const mediaGets = filesGetMock.mock.calls.filter(
      (c) => (c[0] as { alt?: string } | undefined)?.alt === "media"
    );

    expect(mediaGets.length).toBe(0);
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("list filters to files with fsdkKey and applies prefix client-side", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("docs/a.txt", "x");
    await files.upload("docs/b.txt", "x");
    await files.upload("other/c.txt", "x");
    // Inject a foreign Drive file (no fsdkKey, same root) — should not show up.
    store.set("foreign", {
      appProperties: {},
      id: "foreign",
      mimeType: "text/plain",
      name: "foreign.txt",
      parents: ["rootX"],
      size: "1",
    });

    const all = await files.list();
    expect(all.items.map((i) => i.key).toSorted()).toEqual([
      "docs/a.txt",
      "docs/b.txt",
      "other/c.txt",
    ]);

    const docs = await files.list({ prefix: "docs/" });
    expect(docs.items.map((i) => i.key).toSorted()).toEqual([
      "docs/a.txt",
      "docs/b.txt",
    ]);
  });

  test("list caps the page size at Drive's 1000-file maximum", async () => {
    // `files.list` rejects a `pageSize` above 1000 with a 400; `limit` is a
    // per-page cap, so a larger request is clamped rather than refused.
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.list({ limit: 5000 });
    expect(filesListMock.mock.calls.at(-1)?.[0]).toMatchObject({
      pageSize: 1000,
    });
    await files.list({ limit: 50 });
    expect(filesListMock.mock.calls.at(-1)?.[0]).toMatchObject({
      pageSize: 50,
    });
  });

  test("list with a delimiter synthesizes common prefixes from fsdkKeys", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("photos/cover.jpg", "x");
    await files.upload("photos/2023/a.jpg", "x");
    await files.upload("photos/2024/b.jpg", "x");

    const { items, prefixes } = await files.list({
      delimiter: "/",
      prefix: "photos/",
    });

    expect(items.map((i) => i.key)).toEqual(["photos/cover.jpg"]);
    expect(prefixes).toEqual(["photos/2023/", "photos/2024/"]);
  });

  test("copy creates new file with the new fsdkKey and caches id", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("from.txt", "hi");
    await files.copy("from.txt", "to.txt");
    expect(filesCopyMock).toHaveBeenCalledTimes(1);

    const args = filesCopyMock.mock.calls[0]?.[0] as {
      requestBody: { appProperties: Record<string, string>; name: string };
    };

    expect(args.requestBody.appProperties.fsdkKey).toBe("to.txt");
    expect(args.requestBody.name).toBe("to.txt");

    // 'to.txt' should now resolve from cache (no extra files.list).
    const before = filesListMock.mock.calls.length;
    await files.head("to.txt");
    expect(filesListMock.mock.calls.length).toBe(before);
  });

  test("upload to an existing key updates it in place (no duplicate)", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("over.txt", "v1");
    await files.upload("over.txt", "v2-longer");

    expect(filesCreateMock).toHaveBeenCalledTimes(1);
    expect(filesUpdateMock).toHaveBeenCalledTimes(1);

    // The update body must not write `parents` (a create-only field).
    const updateArgs = filesUpdateMock.mock.calls[0]?.[0] as {
      requestBody: { parents?: string[] };
    };

    expect(updateArgs.requestBody.parents).toBeUndefined();

    // Exactly one Drive file carries the virtual key.
    const carriers = [...store.values()].filter(
      (f) => f.appProperties?.fsdkKey === "over.txt"
    );

    expect(carriers).toHaveLength(1);
    // A fresh instance (cold id cache) resolves the key cleanly — this is
    // what used to throw Conflict once a duplicate existed.
    const fresh = new Files({ adapter: googleDrive(baseOpts) });
    await expect(fresh.head("over.txt")).resolves.toMatchObject({
      key: "over.txt",
      size: "v2-longer".length,
    });
  });

  test("copy onto an existing key replaces it (no duplicate)", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("src.txt", "hi");
    await files.upload("dst.txt", "old");
    await files.copy("src.txt", "dst.txt");

    const carriers = [...store.values()].filter(
      (f) => f.appProperties?.fsdkKey === "dst.txt"
    );

    expect(carriers).toHaveLength(1);
    const fresh = new Files({ adapter: googleDrive(baseOpts) });
    const body = await fresh.download("dst.txt").then((f) => f.text());
    expect(body).toBe(`body-${carriers[0]?.id}`);
  });

  test("delete is idempotent on missing keys", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    // Should not throw — no file with that fsdkKey exists.
    await files.delete("ghost.txt");
  });

  test("delete removes an existing file and evicts its cached fileId", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    expect(filesDeleteMock).not.toHaveBeenCalled();
    await files.delete("a.txt");
    expect(filesDeleteMock).toHaveBeenCalledTimes(1);
    // The file is gone — head() now re-resolves via files.list and 404s.
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("NotFound");
  });

  test("a cached fileId another instance replaced is evicted and re-resolved", async () => {
    // Two processes over one Drive: A caches k.txt's id, then B deletes and
    // re-uploads the key, which lands under a new id.
    const a = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    const b = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await a.upload("k.txt", "v1");
    await expect(a.exists("k.txt")).resolves.toBe(true);
    await b.delete("k.txt");
    await b.upload("k.txt", "v2-longer");

    const liveId = [...store.values()].find(
      (f) => f.appProperties?.fsdkKey === "k.txt"
    )?.id;

    await expect(a.head("k.txt")).resolves.toMatchObject({
      size: "v2-longer".length,
    });
    await expect(a.exists("k.txt")).resolves.toBe(true);
    await expect(a.download("k.txt").then((f) => f.text())).resolves.toBe(
      `body-${liveId}`
    );

    // And a delete through the stale cache removes the live file instead of
    // resolving on the dead id's 404 while the key lives on.
    const stale = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await stale.upload("d.txt", "v1");
    await b.delete("d.txt");
    await b.upload("d.txt", "v2");
    await stale.delete("d.txt");
    await expect(b.exists("d.txt")).resolves.toBe(false);
  });

  test("a stale cached id re-resolves for copy and url too", async () => {
    const opts = { ...baseOpts, publicByDefault: true };
    const a = new Files({ adapter: googleDrive(opts), retries: 0 });
    const b = new Files({ adapter: googleDrive(opts), retries: 0 });
    await a.upload("src.txt", "v1");
    await b.delete("src.txt");
    await b.upload("src.txt", "v2");

    const liveId = [...store.values()].find(
      (f) => f.appProperties?.fsdkKey === "src.txt"
    )?.id;

    await expect(a.url("src.txt")).resolves.toBe(
      `https://drive.google.com/uc?export=download&id=${liveId}`
    );
    await a.upload("src2.txt", "v1");
    await b.delete("src2.txt");
    await b.upload("src2.txt", "v2");
    await a.copy("src2.txt", "dst.txt");

    const copied = [...store.values()].find(
      (f) => f.appProperties?.fsdkKey === "dst.txt"
    );

    expect(copied).toBeDefined();
    // The copy came from the live source, not a 404 on the dead id.
    expect(filesCopyMock.mock.calls.at(-1)?.[0]).toMatchObject({
      fileId: [...store.values()].find(
        (f) => f.appProperties?.fsdkKey === "src2.txt"
      )?.id,
    });
  });

  test("a trashed file reads as gone, through the cache and a fresh lookup alike", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
      retries: 0,
    });

    await files.upload("t.txt", "v1");

    const trashed = [...store.values()].find(
      (f) => f.appProperties?.fsdkKey === "t.txt"
    ) as FakeFile;

    // Each probe below runs against a cached id for a file the user then
    // trashes in the Drive UI (files.get still answers for it).
    const cacheThenTrash = async (): Promise<void> => {
      trashed.trashed = false;
      await files.head("t.txt");
      trashed.trashed = true;
    };

    await cacheThenTrash();
    await expect(files.exists("t.txt")).resolves.toBe(false);
    await cacheThenTrash();
    await expect(files.head("t.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    await cacheThenTrash();
    await expect(files.download("t.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    await cacheThenTrash();
    await expect(
      files.download("t.txt", { as: "stream" })
    ).rejects.toMatchObject({ code: "NotFound" });
    await cacheThenTrash();
    await expect(files.url("t.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    await cacheThenTrash();
    await expect(files.copy("t.txt", "t2.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(filesCopyMock).not.toHaveBeenCalled();
    // Deleting the key is a no-op that leaves the trashed file in the trash
    // rather than purging it.
    await cacheThenTrash();
    await files.delete("t.txt");
    expect(store.has(trashed.id)).toBe(true);
    // A cold instance's lookup skips trashed files as well.
    const fresh = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await expect(fresh.exists("t.txt")).resolves.toBe(false);

    // Re-uploading the key elsewhere writes a new live file; the instance
    // holding the trashed id resolves to it, and deleting removes it (not the
    // trashed copy).
    await cacheThenTrash();
    await fresh.upload("t.txt", "v2");
    await expect(files.head("t.txt")).resolves.toMatchObject({ size: 2 });
    await cacheThenTrash();
    await files.delete("t.txt");
    await expect(fresh.exists("t.txt")).resolves.toBe(false);
    expect(store.has(trashed.id)).toBe(true);
  });

  test("resolve fileId is scoped to rootFolderId", async () => {
    store.set("outside-1", {
      appProperties: { fsdkKey: "secret.txt" },
      id: "outside-1",
      md5Checksum: "etag-outside-1",
      mimeType: "text/plain",
      modifiedTime: STABLE_MODIFIED,
      name: "secret.txt",
      parents: ["outsideRoot"],
      size: "6",
    });
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const missing = await files
      .head("secret.txt")
      .catch((error: unknown) => error);

    expect(missing).toBeInstanceOf(FilesError);
    expect((missing as FilesError).code).toBe("NotFound");

    const [listArgs] = filesListMock.mock.calls.at(-1) ?? [];
    expect((listArgs as { q?: string }).q).toContain("'rootX' in parents");

    await files.upload("scoped.txt", "inside");
    store.set("outside-2", {
      appProperties: { fsdkKey: "scoped.txt" },
      id: "outside-2",
      md5Checksum: "etag-outside-2",
      mimeType: "text/plain",
      modifiedTime: STABLE_MODIFIED,
      name: "scoped.txt",
      parents: ["outsideRoot"],
      size: "7",
    });
    const fresh = new Files({ adapter: googleDrive(baseOpts) });
    await expect(fresh.head("scoped.txt")).resolves.toMatchObject({
      key: "scoped.txt",
    });
  });

  test("resolve fileId throws Conflict when two files share a virtual key", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("dup.txt", "hi");

    // Inject a duplicate via the store directly.
    const dup: FakeFile = {
      appProperties: { fsdkKey: "dup.txt" },
      id: "dup-2",
      md5Checksum: "etag-dup-2",
      mimeType: "text/plain",
      modifiedTime: STABLE_MODIFIED,
      name: "dup.txt",
      parents: ["rootX"],
      size: "2",
    };

    store.set("dup-2", dup);
    // Bust the cache so the next resolve actually queries.
    // Removes one entry + cache; second remains.
    await files.delete("dup.txt");
    await expect(files.head("dup.txt")).resolves.toBeDefined();
    // Re-add duplicates and bust cache again.
    store.set("dup-3", { ...dup, id: "dup-3" });
    // Force a fresh resolve: instantiate a new adapter (cache is per-instance).
    const fresh = new Files({ adapter: googleDrive(baseOpts) });
    const err = await fresh.head("dup.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Conflict");
  });

  test("url throws when publicByDefault is false", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.url("a.txt")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/publicByDefault/u),
    });
  });

  test("url throws on responseContentDisposition (always unsupported)", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    });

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

  test("url returns drive.google.com URL when publicByDefault is true", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toBe("https://drive.google.com/uc?export=download&id=id-1");
  });

  test("url grants the public permission for keys upload() didn't write", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    await files.copy("a.txt", "b.txt");
    // A client upload through signedUploadUrl() lands without the adapter
    // seeing it; model it as a file that appears in the folder directly.
    store.set("id-ext", {
      appProperties: { fsdkKey: "c.txt" },
      id: "id-ext",
      name: "c.txt",
      parents: ["rootX"],
    });
    permissionsCreateMock.mockClear();

    expect(await files.url("b.txt")).toBe(
      "https://drive.google.com/uc?export=download&id=id-2"
    );
    expect(await files.url("c.txt")).toBe(
      "https://drive.google.com/uc?export=download&id=id-ext"
    );

    const granted = permissionsCreateMock.mock.calls.map(
      (call) =>
        call[0] as { fileId: string; requestBody: Record<string, string> }
    );

    expect(granted.map((g) => g.fileId)).toEqual(["id-2", "id-ext"]);
    expect(granted[0]?.requestBody).toEqual({ role: "reader", type: "anyone" });
  });

  test("signedUploadUrl POSTs resumable initiation and returns Location URL", async () => {
    let captured: { url: string; init: RequestInit | undefined } | undefined;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      captured = {
        init,
        url: typeof input === "string" ? input : input.toString(),
      };

      return Promise.resolve(
        new Response(null, {
          headers: {
            Location:
              "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=xyz",
          },
          status: 200,
        })
      );
    }) as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });

    const out = await files.signedUploadUrl("a.txt", {
      contentType: "text/plain",
      expiresIn: 3600,
    });

    expect(out).toEqual({
      headers: { "Content-Type": "text/plain" },
      method: "PUT",
      url: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=xyz",
    });
    expect(captured?.url).toContain("uploadType=resumable");
    expect(captured?.url).toContain("supportsAllDrives=true");
    const headers = captured?.init?.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${ACCESS_TOKEN}`);
    expect(headers["X-Upload-Content-Type"]).toBe("text/plain");
    expect(headers["X-Upload-Content-Length"]).toBeUndefined();
    const body = JSON.parse(captured?.init?.body as string);
    expect(body.name).toBe("a.txt");
    expect(body.parents).toEqual(["rootX"]);
    expect(body.appProperties.fsdkKey).toBe("a.txt");
  });

  test("signedUploadUrl PATCHes the existing file id when the key exists", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "old");

    let captured: { url: string; init: RequestInit | undefined } | undefined;
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      captured = {
        init,
        url: typeof input === "string" ? input : input.toString(),
      };

      return Promise.resolve(
        new Response(null, {
          headers: {
            Location:
              "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upd",
          },
          status: 200,
        })
      );
    }) as typeof fetch;

    const out = await files.signedUploadUrl("a.txt", { expiresIn: 3600 });
    expect(out.url).toBe(
      "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upd"
    );
    expect(captured?.init?.method).toBe("PATCH");
    expect(captured?.url).toContain("/files/id-1?uploadType=resumable");
    const body = JSON.parse(captured?.init?.body as string);
    // `parents` is create-only and must be absent on an update session.
    expect(body.parents).toBeUndefined();
    expect(body.appProperties.fsdkKey).toBe("a.txt");
  });

  test("signedUploadUrl on an existing key clears the previous upload's appProperties", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "old", {
      contentType: "text/html",
      metadata: { owner: "u1" },
    });
    let body: { appProperties: Record<string, string | null> } | undefined;
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      body = JSON.parse(init?.body as string);

      return Promise.resolve(
        new Response(null, {
          headers: {
            Location:
              "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upd",
          },
          status: 200,
        })
      );
    }) as typeof fetch;
    await files.signedUploadUrl("a.txt", { expiresIn: 3600 });
    expect(body?.appProperties).toEqual({
      fsdkContentType: null,
      fsdkKey: "a.txt",
      owner: null,
    });
  });

  test("keys and metadata that overflow Drive's 124-byte appProperty cap fail as Invalid up front", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    // `fsdkKey` is 7 bytes, leaving 117 for the key itself.
    await files.upload("k".repeat(117), "ok");
    const tooLong = "k".repeat(118);

    const expected = {
      code: "Invalid",
      message: expect.stringContaining("124-byte"),
      permanent: true,
    };

    filesCreateMock.mockClear();
    filesListMock.mockClear();
    await expect(files.upload(tooLong, "x")).rejects.toMatchObject(expected);
    // Multi-byte characters count by their UTF-8 length.
    await expect(files.upload("é".repeat(59), "x")).rejects.toMatchObject(
      expected
    );
    await expect(
      files.upload("a.txt", "x", { metadata: { note: "n".repeat(121) } })
    ).rejects.toMatchObject(expected);
    await expect(files.copy("k".repeat(117), tooLong)).rejects.toMatchObject(
      expected
    );
    await expect(
      files.signedUploadUrl(tooLong, { expiresIn: 60 })
    ).rejects.toMatchObject(expected);
    await expect(
      files.upload(tooLong, "x", { control: new UploadControl() })
    ).rejects.toMatchObject(expected);
    expect(filesCreateMock).not.toHaveBeenCalled();
    expect(filesListMock).not.toHaveBeenCalled();
    expect(filesCopyMock).not.toHaveBeenCalled();
  });

  test("signedUploadUrl rejects maxSize because Drive sessions cannot enforce it", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, maxSize: 1024 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
  });

  test("signedUploadUrl rejects minSize because Drive sessions cannot enforce it", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
  });

  test("signedUploadUrl throws when adapter constructed with `client` escape hatch", async () => {
    const files = new Files({
      adapter: googleDrive({
        client: fakeDriveClient as never,
        rootFolderId: "rootX",
      }),
    });

    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/escape hatch|client/iu),
    });
  });

  test("declares its capabilities", () => {
    const caps = new Files({ adapter: googleDrive(baseOpts) }).capabilities;
    // Drive never serves a stored Cache-Control, so it isn't claimed.
    expect(caps.cacheControl).toBe(false);
    expect(caps.delimiter).toBe("any");
    expect(caps.metadata).toBe(true);
    expect(caps.rangeRead).toBe(true);
    expect(caps.resumable).toBe(true);
    expect(caps.serverSideCopy).toBe(true);
    // A resumable upload session enforces no size limit, and binds the
    // content type given at initiation.
    expect(caps.signedUpload).toEqual({
      contentType: true,
      maxSize: false,
      supported: true,
    });
    // No signed-URL primitive: the public-link mode is permanent.
    expect(caps.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    expect(caps.publicUrl).toBe(false);
    expect(caps.uploadProgress).toBe(false);
  });

  test("publicUrl reflects the public-link mode", () => {
    const caps = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    }).capabilities;

    expect(caps.publicUrl).toBe(true);
    expect(caps.signedUrl.supported).toBe(false);
  });

  test("url refuses expiresIn even in the public-link mode", async () => {
    const files = new Files({
      adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    await expect(files.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/expiresIn/u),
    });
  });

  test("upload refuses cacheControl before any Drive call", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("a.txt", "v1", { cacheControl: "max-age=60" })
    ).rejects.toMatchObject({ code: "Unsupported" });
    expect(filesCreateMock).not.toHaveBeenCalled();
    expect(filesListMock).not.toHaveBeenCalled();
  });

  test("the `client` escape hatch has no resumable uploads to offer", async () => {
    const files = new Files({
      adapter: googleDrive({
        client: fakeDriveClient as never,
        rootFolderId: "rootX",
      }),
    });

    expect(files.capabilities.resumable).toBe(false);
    await expect(
      files.upload("a.txt", "hello", { control: new UploadControl() })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/resumable/u),
    });
    expect(filesListMock).not.toHaveBeenCalled();
  });

  test("signedUpload is unsupported when built from the `client` escape hatch", () => {
    // No auth handle to mint the session's access token from, so
    // signedUploadUrl() always refuses (see the test above).
    const caps = new Files({
      adapter: googleDrive({
        client: fakeDriveClient as never,
        rootFolderId: "rootX",
      }),
    }).capabilities;

    expect(caps.signedUpload).toEqual({
      contentType: false,
      maxSize: false,
      supported: false,
    });
  });

  test("signedUploadUrl maps a non-OK resumable initiation to a provider error", async () => {
    // The non-OK branch reads the response body for context but guards it
    // with `.catch(() => "")`; force `text()` to reject so that fallback
    // arrow fires and the resulting error still classifies by status.
    globalThis.fetch = (() =>
      Promise.resolve({
        headers: new Headers(),
        ok: false,
        status: 403,
        statusText: "Forbidden",
        text: () => Promise.reject(new Error("body stream errored")),
      })) as unknown as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const err = await files
      .signedUploadUrl("a.txt", { expiresIn: 60 })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Unauthorized");
    expect((err as FilesError).message).toMatch(
      /resumable session initiation/u
    );
  });

  test("signedUploadUrl throws when the resumable response has no Location header", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, { headers: {}, status: 200 })
      )) as unknown as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toThrow(/missing Location header/u);
  });

  test("download propagates 404 as NotFound", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const err = await files
      .download("nope.txt")
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("NotFound");
  });

  // Drive returns its HTTP status on `error.code` (number); each Set in
  // classifyDriveError maps a slice of those statuses to a FilesErrorCode.
  // Force `files.get` to throw with each representative status and verify
  // the mapped code so every branch in classifyDriveError is exercised.
  test.each([
    [404, "NotFound"],
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [409, "Conflict"],
    [412, "Conflict"],
    [500, "Provider"],
    [undefined, "Provider"],
  ] as const)(
    "mapDriveError classifies status %p as %s",
    async (status, expectedCode) => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      // Upload first so the fileId cache is warm — the next head() goes
      // straight to files.get without hitting files.list (which would
      // re-throw a different error path).
      await files.upload("a.txt", "hi");

      const fail = () => {
        const err = new Error(`status ${String(status)}`);

        if (status !== undefined) {
          Object.assign(err, { code: status });
        }

        throw err;
      };

      filesGetMock.mockImplementationOnce(fail);

      // A 404 on a cached id re-resolves the key once and retries, so the
      // retry has to 404 as well for the error to surface.
      if (status === 404) {
        filesGetMock.mockImplementationOnce(fail);
      }

      const err = await files.head("a.txt").catch((error: unknown) => error);
      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe(expectedCode);
    }
  );

  test.each(["rateLimitExceeded", "userRateLimitExceeded"])(
    "mapDriveError keeps a 403 %s retryable (Provider)",
    async (reason) => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      await files.upload("a.txt", "hi");
      filesGetMock.mockImplementationOnce(() => {
        throw Object.assign(new Error("rate limited"), {
          code: 403,
          response: {
            data: {
              error: {
                code: 403,
                errors: [{ domain: "usageLimits", reason }],
                message: "Rate Limit Exceeded",
              },
            },
            status: 403,
          },
        });
      });

      const err = await files
        .head("a.txt", { retries: 0 })
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toBe("Rate Limit Exceeded");
    }
  );

  test("mapDriveError still maps a 403 with a non-rate-limit reason to Unauthorized", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    filesGetMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("forbidden"), {
        code: 403,
        response: {
          data: {
            error: {
              errors: [{ reason: "insufficientFilePermissions" }, "junk"],
            },
          },
        },
      });
    });
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("mapDriveError reports a thrown non-object as Provider", () => {
    expect(mapDriveError("boom")).toMatchObject({
      code: "Provider",
      message: "Drive error",
    });
  });

  test("mapDriveError maps a rejected OAuth grant to Unauthorized", async () => {
    // google-auth-library surfaces a revoked refresh token or a bad
    // service-account key as the token endpoint's 400, whose `error` is an
    // RFC 6749 code string rather than Drive's error object.
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    filesGetMock.mockImplementationOnce(() => {
      throw Object.assign(new Error("invalid_grant"), {
        response: {
          data: {
            error: "invalid_grant",
            error_description: "Token has been expired or revoked.",
          },
          status: 400,
        },
        status: 400,
      });
    });

    const err = await files
      .head("a.txt", { retries: 0 })
      .catch((error: unknown) => error);

    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("a rate-limited session initiation stays retryable; a 401 doesn't", async () => {
    const rateLimited = JSON.stringify({
      error: {
        code: 403,
        errors: [{ domain: "usageLimits", reason: "userRateLimitExceeded" }],
        message: "User Rate Limit Exceeded",
      },
    });

    const files = new Files({ adapter: googleDrive(baseOpts) });
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(rateLimited, { status: 403 })
      )) as unknown as typeof fetch;
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, retries: 0 })
    ).rejects.toMatchObject({ code: "Provider" });
    await expect(
      files.upload("a.txt", "data", {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toMatchObject({ code: "Provider" });

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response("{}", { status: 401 })
      )) as unknown as typeof fetch;
    await expect(
      files.upload("a.txt", "data", {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toMatchObject({
      code: "Unauthorized",
      message: expect.stringContaining("resumable session initiation failed"),
    });
  });

  test("mapDriveError prefers response.status over top-level code", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    filesGetMock.mockImplementationOnce(() => {
      // Some googleapis wrappers surface the HTTP status under
      // `error.response.status` instead of `error.code` — make sure that
      // fallback path classifies correctly too.
      throw Object.assign(new Error("forbidden"), {
        response: {
          data: { error: { message: "Permission denied on file" } },
          status: 403,
        },
      });
    });
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Unauthorized");
    expect((err as FilesError).message).toBe("Permission denied on file");
  });

  test("a failed key lookup is mapped and stops the upload before any write", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    filesListMock.mockImplementationOnce(() =>
      Promise.reject(driveFailure(403, "Insufficient permissions"))
    );
    await expect(files.upload("a.txt", "hi")).rejects.toMatchObject({
      code: "Unauthorized",
      message: "Insufficient permissions",
    });
    expect(filesCreateMock).not.toHaveBeenCalled();
    expect(filesUpdateMock).not.toHaveBeenCalled();
  });

  test("a key lookup that matches a file without an id is a Provider error", async () => {
    store.set("blank", {
      appProperties: { fsdkKey: "a.txt" },
      id: "",
      name: "a.txt",
      parents: ["rootX"],
    });
    const files = new Files({ adapter: googleDrive(baseOpts), retries: 0 });
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "Provider",
      message: "google-drive: list returned no fileId for a.txt",
    });
    expect(filesGetMock).not.toHaveBeenCalled();
  });

  test("list maps a failing files.list call, flat and delimited alike", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    filesListMock.mockImplementationOnce(loginRequired);
    await expect(files.list()).rejects.toMatchObject({
      code: "Unauthorized",
      message: "Login Required",
    });
    filesListMock.mockImplementationOnce(loginRequired);
    await expect(files.list({ delimiter: "/" })).rejects.toMatchObject({
      code: "Unauthorized",
      message: "Login Required",
    });
  });

  test("delete surfaces a failure other than NotFound and still evicts the cached id", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("a.txt", "hi");
    filesDeleteMock.mockImplementationOnce(() =>
      Promise.reject(driveFailure(403, "The user does not have permission"))
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
      message: "The user does not have permission",
    });
    expect(store.has("id-1")).toBe(true);
    // The cache entry is dropped either way, so the next read re-resolves.
    const before = filesListMock.mock.calls.length;
    await files.head("a.txt");
    expect(filesListMock.mock.calls.length).toBe(before + 1);
  });

  test("copy onto a key whose old file vanished before its cleanup still succeeds", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("src.txt", "hi");
    await files.upload("dst.txt", "old");
    // Another process purges the clobbered dst.txt between the lookup and
    // the adapter's own cleanup delete, which then 404s.
    filesDeleteMock.mockImplementationOnce((params) => {
      store.delete((params as { fileId: string }).fileId);

      return Promise.reject(driveFailure(404, "File not found: id-2"));
    });
    await files.copy("src.txt", "dst.txt");

    const carriers = [...store.values()].filter(
      (f) => f.appProperties?.fsdkKey === "dst.txt"
    );

    expect(carriers.map((f) => f.id)).toEqual(["id-3"]);
    // The copy's id is cached: no lookup needed to read it back.
    const before = filesListMock.mock.calls.length;
    await expect(files.head("dst.txt")).resolves.toMatchObject({
      key: "dst.txt",
    });
    expect(filesListMock.mock.calls.length).toBe(before);
  });

  test("copy surfaces a failed cleanup of the clobbered file", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("src.txt", "hi");
    await files.upload("dst.txt", "old");
    filesDeleteMock.mockImplementationOnce(() =>
      Promise.reject(driveFailure(403, "Cannot delete id-2"))
    );
    await expect(files.copy("src.txt", "dst.txt")).rejects.toMatchObject({
      code: "Unauthorized",
      message: "Cannot delete id-2",
    });
    expect(filesCopyMock).toHaveBeenCalledTimes(1);
    expect(filesDeleteMock.mock.calls[0]?.[0]).toMatchObject({
      fileId: "id-2",
    });
  });

  test("signedUploadUrl refuses to open a session without an access token", async () => {
    let fetched = false;
    globalThis.fetch = (() => {
      fetched = true;

      return Promise.resolve(new Response(null, { status: 200 }));
    }) as unknown as typeof fetch;
    jwtTokenSpy.mockImplementationOnce(() => Promise.resolve({ token: null }));
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60, retries: 0 })
    ).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("failed to mint access token"),
    });
    expect(fetched).toBe(false);
    expect(filesListMock).not.toHaveBeenCalled();
  });

  test("signedUploadUrl maps a rejected OAuth grant to Unauthorized without retrying", async () => {
    const revoked = Object.assign(new Error("invalid_grant"), {
      response: { data: { error: "invalid_grant" }, status: 400 },
    });

    jwtTokenSpy.mockClear();
    jwtTokenSpy.mockImplementationOnce(() => Promise.reject(revoked));

    const files = new Files({
      adapter: googleDrive(baseOpts),
      retries: { backoff: () => 0, max: 2 },
    });

    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({ cause: revoked, code: "Unauthorized" });
    expect(jwtTokenSpy).toHaveBeenCalledTimes(1);
  });

  test("signedUploadUrl maps a network failure on the session POST", async () => {
    const networkError = new TypeError("fetch failed");
    globalThis.fetch = (() =>
      Promise.reject(networkError)) as unknown as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const err = await files
      .signedUploadUrl("a.txt", { expiresIn: 60, retries: 0 })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect(err).toMatchObject({ code: "Provider", message: "fetch failed" });
    expect((err as FilesError).cause).toBe(networkError);
  });

  describe("signal forwarding", () => {
    test("upload forwards the signal to files.create", async () => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      const { signal } = new AbortController();
      await files.upload("a.txt", "hello", { signal });
      expect(reqOptsOf(filesCreateMock)?.signal).toBe(signal);
    });

    test("upload forwards the signal to permissions.create when public", async () => {
      const files = new Files({
        adapter: googleDrive({ ...baseOpts, publicByDefault: true }),
      });

      const { signal } = new AbortController();
      await files.upload("a.txt", "hello", { signal });
      expect(reqOptsOf(permissionsCreateMock)?.signal).toBe(signal);
    });

    test("download forwards the signal to files.get (meta + media)", async () => {
      const seed = new Files({ adapter: googleDrive(baseOpts) });
      await seed.upload("a.txt", "hello");
      filesGetMock.mockClear();
      const { signal } = new AbortController();
      await new Files({ adapter: googleDrive(baseOpts) }).download("a.txt", {
        signal,
      });
      expect(filesGetMock.mock.calls.length).toBeGreaterThan(0);
      expect(
        filesGetMock.mock.calls.every(
          (c) =>
            (c[1] as { signal?: AbortSignal } | undefined)?.signal === signal
        )
      ).toBe(true);
    });

    test("head forwards the signal to files.get", async () => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      await files.upload("a.txt", "hello");
      filesGetMock.mockClear();
      const { signal } = new AbortController();
      await files.head("a.txt", { signal });
      expect(reqOptsOf(filesGetMock)?.signal).toBe(signal);
    });

    test("delete forwards the signal to files.delete", async () => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.delete("a.txt", { signal });
      expect(reqOptsOf(filesDeleteMock)?.signal).toBe(signal);
    });

    test("copy forwards the signal to files.copy", async () => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.copy("a.txt", "b.txt", { signal });
      expect(reqOptsOf(filesCopyMock)?.signal).toBe(signal);
    });

    test("list forwards the signal to files.list", async () => {
      const files = new Files({ adapter: googleDrive(baseOpts) });
      const { signal } = new AbortController();
      await files.list({ signal });
      expect(reqOptsOf(filesListMock)?.signal).toBe(signal);
    });

    test("signedUploadUrl forwards the signal to the resumable fetch", async () => {
      let seenSignal: AbortSignal | undefined;
      globalThis.fetch = ((
        _input: string | URL | Request,
        init?: RequestInit
      ) => {
        seenSignal = init?.signal ?? undefined;

        return Promise.resolve(
          new Response(null, {
            headers: {
              Location:
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
            },
            status: 200,
          })
        );
      }) as typeof fetch;
      const files = new Files({ adapter: googleDrive(baseOpts) });
      const { signal } = new AbortController();
      await files.signedUploadUrl("a.txt", { expiresIn: 60, signal });
      expect(seenSignal).toBe(signal);
    });
  });
});

describe("google-drive resumable uploads", () => {
  const CHUNK = 256 * 1024;

  const driveResult = () =>
    Response.json({
      id: "file-1",
      md5Checksum: "md5abc",
      mimeType: "application/octet-stream",
      modifiedTime: "2024-01-02T03:04:05.000Z",
      size: String(CHUNK + 10),
    });

  test("fresh upload opens a session, PUTs chunks, and finalizes", async () => {
    const ranges: string[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        return Promise.resolve(
          new Response(null, {
            headers: {
              Location:
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
            },
            status: 200,
          })
        );
      }

      const range =
        ((init?.headers ?? {}) as Record<string, string>)["Content-Range"] ??
        "";

      ranges.push(range);

      return Promise.resolve(
        range.endsWith("/*")
          ? new Response(null, {
              headers: { Range: `bytes=0-${CHUNK - 1}` },
              status: 308,
            })
          : driveResult()
      );
    }) as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });
    const control = new UploadControl();

    const result = await files.upload("big.bin", new Uint8Array(CHUNK + 10), {
      control,
      multipart: { partSize: CHUNK },
    });

    expect(result.etag).toBe("md5abc");
    expect(result.size).toBe(CHUNK + 10);
    expect(control.status).toBe("completed");
    expect(control.session?.provider).toBe("google-drive");
    expect(ranges[0]).toBe(`bytes 0-${CHUNK - 1}/*`);
  });

  test("resumable upload to an existing key PATCHes its file id", async () => {
    const inits: { method: string; url: string; body?: string }[] = [];
    globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
      const method = init?.method ?? "GET";

      if (method === "POST" || method === "PATCH") {
        inits.push({
          body: init?.body as string,
          method,
          url: typeof input === "string" ? input : input.toString(),
        });

        return Promise.resolve(
          new Response(null, {
            headers: {
              Location:
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=upd",
            },
            status: 200,
          })
        );
      }

      const range =
        ((init?.headers ?? {}) as Record<string, string>)["Content-Range"] ??
        "";

      return Promise.resolve(
        range.endsWith("/*")
          ? new Response(null, {
              headers: { Range: `bytes=0-${CHUNK - 1}` },
              status: 308,
            })
          : driveResult()
      );
    }) as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });
    await files.upload("big.bin", "old-small", { metadata: { stale: "x" } });

    const result = await files.upload("big.bin", new Uint8Array(CHUNK + 10), {
      control: new UploadControl(),
      metadata: { fresh: "y" },
      multipart: { partSize: CHUNK },
    });

    expect(result.size).toBe(CHUNK + 10);
    expect(inits).toHaveLength(1);
    expect(inits[0]?.method).toBe("PATCH");
    expect(inits[0]?.url).toContain("/files/id-1?uploadType=resumable");

    const initBody = JSON.parse(inits[0]?.body ?? "{}") as {
      parents?: string[];
      appProperties: Record<string, string | null>;
    };

    // `parents` is create-only and must be absent on an update session.
    expect(initBody.parents).toBeUndefined();
    // Drive merges appProperties on update, so the previous version's keys
    // the new upload doesn't set must be cleared explicitly.
    expect(initBody.appProperties.stale).toBeNull();
    expect(initBody.appProperties.fresh).toBe("y");

    // Still exactly one Drive file carries the key.
    const carriers = [...store.values()].filter(
      (f) => f.appProperties?.fsdkKey === "big.bin"
    );

    expect(carriers).toHaveLength(1);
  });

  test("resume reads the session offset, then sends the rest", async () => {
    const puts: string[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const range =
        ((init?.headers ?? {}) as Record<string, string>)["Content-Range"] ??
        "";

      if (range === "bytes */*") {
        return Promise.resolve(
          new Response(null, {
            headers: { Range: `bytes=0-${CHUNK - 1}` },
            status: 308,
          })
        );
      }

      puts.push(range);

      return Promise.resolve(driveResult());
    }) as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });

    const token: ResumableUploadSession = {
      key: "big.bin",
      provider: "google-drive",
      uri: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
    };

    const result = await files.upload("big.bin", new Uint8Array(CHUNK + 10), {
      control: UploadControl.from(token),
      multipart: { partSize: CHUNK },
    });

    expect(result.size).toBe(CHUNK + 10);
    expect(puts).toEqual([`bytes ${CHUNK}-${CHUNK + 9}/${CHUNK + 10}`]);
  });

  test("resuming an untrusted session uri is rejected", async () => {
    globalThis.fetch = (() =>
      Promise.resolve(driveResult())) as unknown as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });

    const token: ResumableUploadSession = {
      key: "big.bin",
      provider: "google-drive",
      uri: "https://attacker.example/session/abc",
    };

    await expect(
      files.upload("big.bin", new Uint8Array(CHUNK + 10), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
      })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/not trusted/u),
    });
  });

  test("abort discards the session via DELETE", async () => {
    const methods: string[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const method = init?.method ?? "GET";
      methods.push(method);

      if (method === "POST") {
        return Promise.resolve(
          new Response(null, {
            headers: {
              Location:
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
            },
            status: 200,
          })
        );
      }

      if (method === "DELETE") {
        return Promise.resolve(new Response(null, { status: 204 }));
      }

      const range =
        ((init?.headers ?? {}) as Record<string, string>)["Content-Range"] ??
        "";

      return Promise.resolve(
        range.endsWith("/*")
          ? new Response(null, {
              headers: { Range: `bytes=0-${CHUNK - 1}` },
              status: 308,
            })
          : driveResult()
      );
    }) as typeof fetch;

    const files = new Files({ adapter: googleDrive(baseOpts) });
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
  });

  test("a failed session initiation is wrapped", async () => {
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        return Promise.resolve(new Response("nope", { status: 500 }));
      }

      return Promise.resolve(driveResult());
    }) as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("x.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a session is never opened without an access token", async () => {
    let fetched = false;
    globalThis.fetch = (() => {
      fetched = true;

      return Promise.resolve(driveResult());
    }) as unknown as typeof fetch;
    jwtTokenSpy.mockImplementationOnce(() => Promise.resolve({ token: null }));
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("x.bin", "data", {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("failed to mint access token"),
    });
    expect(fetched).toBe(false);
    expect(filesListMock).not.toHaveBeenCalled();
  });

  test("a session response without a Location header is a Provider error", async () => {
    const methods: string[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      methods.push(init?.method ?? "GET");

      return Promise.resolve(new Response(null, { status: 200 }));
    }) as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("x.bin", "data", {
        control: new UploadControl(),
        retries: 0,
      })
    ).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("missing Location header"),
    });
    // Only the initiation went out; no chunk was sent to a guessed URL.
    expect(methods).toEqual(["POST"]);
  });

  test("a failed chunk PUT throws", async () => {
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      if ((init?.method ?? "GET") === "POST") {
        return Promise.resolve(
          new Response(null, {
            headers: {
              Location:
                "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
            },
            status: 200,
          })
        );
      }

      return Promise.resolve(new Response(null, { status: 500 }));
    }) as typeof fetch;
    const files = new Files({ adapter: googleDrive(baseOpts) });
    await expect(
      files.upload("x.bin", new Uint8Array(CHUNK + 10), {
        control: new UploadControl(),
        multipart: { partSize: CHUNK },
        retries: 0,
      })
    ).rejects.toThrow(/chunk upload failed|upload failed/u);
  });

  test("resuming a non-google-drive token throws", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });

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

  test("resuming a mismatched key throws", async () => {
    const files = new Files({ adapter: googleDrive(baseOpts) });

    const token: ResumableUploadSession = {
      key: "other.bin",
      provider: "google-drive",
      uri: "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&upload_id=abc",
    };

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });
});
