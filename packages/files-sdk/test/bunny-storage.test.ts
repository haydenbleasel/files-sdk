import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import { Files } from "../src/index.js";
import { FilesError } from "../src/internal/errors.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { expectSourceReleased, refuseUpload } from "./refused-upload.js";

interface StoredEntry {
  bytes: Uint8Array;
  contentType: string;
  checksum: string | null;
  lastChanged: Date;
}

const backing = new Map<string, StoredEntry>();

// The object a request path addresses. Mirrors the real SDK, which appends the
// path to the zone URL's `pathname` (the URL parser leaves a `%` as written,
// turns `\` into `/` and drops tabs), and the server, which percent-decodes it.
const stripPath = (path: string): string => {
  const url = new URL("https://storage.bunnycdn.com/zone/");
  url.pathname = `${url.pathname}${path}`;

  return decodeURIComponent(url.pathname.slice("/zone/".length)).replace(
    /^\/+/u,
    ""
  );
};

const bytesFromStream = async (
  stream: ReadableStream<Uint8Array>
): Promise<Uint8Array> =>
  new Uint8Array(await new Response(stream).arrayBuffer());

let checksumCounter = 0;

const nextChecksum = () => {
  checksumCounter += 1;

  return `checksum-${checksumCounter}`;
};

const MOCK_ZONE = "uploads";

const DIRECTORY_LISTING_MARKER = "<directory listing>";

const downloadResult = (bytes: Uint8Array) => ({
  length: bytes.byteLength,
  response: new Response(bytes as BodyInit),
  stream: new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  }),
});

// Mirrors `file.download` in the real SDK: a plain GET on the path. A
// directory path (trailing slash) yields the JSON directory listing rather
// than a file body — exactly what `entry.data()` on a *listing* entry does,
// because the SDK builds it from `Path`, the containing directory.
const downloadMock = mock((_storageZone: unknown, path: string) => {
  if (path.endsWith("/")) {
    return Promise.resolve(
      downloadResult(
        new TextEncoder().encode(
          JSON.stringify([{ ObjectName: DIRECTORY_LISTING_MARKER }])
        )
      )
    );
  }

  const key = stripPath(path);
  const entry = backing.get(key);

  if (!entry) {
    return Promise.reject(new Error(`File not found: ${path}`));
  }

  return Promise.resolve(downloadResult(entry.bytes));
});

const makeStorageFile = (
  key: string,
  entry: StoredEntry,
  isDirectory = false,
  fromListing = false,
  requestPath = `/${key}`
) => {
  // Mirror real Bunny semantics:
  //   Path        = "/<StorageZoneName>/<parent-dir>/"   (always trailing /)
  //   ObjectName  = "<filename>" or "<dirname>"           (no slashes)
  const trimmed = key.replace(/\/+$/u, "");
  const lastSlash = trimmed.lastIndexOf("/");
  const objectName = lastSlash === -1 ? trimmed : trimmed.slice(lastSlash + 1);
  const parentDir = lastSlash === -1 ? "" : trimmed.slice(0, lastSlash);
  const path = parentDir ? `/${MOCK_ZONE}/${parentDir}/` : `/${MOCK_ZONE}/`;

  return {
    _tag: "StorageFile" as const,
    checksum: entry.checksum,
    contentType: entry.contentType,
    // `file.get` builds `data` from the requested path; `file.list` builds
    // it from the entry's `Path` (its directory) — see the SDK source.
    data: () => downloadMock(undefined, fromListing ? path : requestPath),
    dateCreated: entry.lastChanged,
    guid: `guid-${key}`,
    isDirectory,
    lastChanged: entry.lastChanged,
    length: entry.bytes.byteLength,
    objectName,
    path,
    replicatedZones: null,
    serverId: 1,
    storageZoneId: 1,
    storageZoneName: MOCK_ZONE,
    userId: "user-1",
  };
};

const connectWithAccessKeyMock = mock(
  (region: string, name: string, accessKey: string) => ({
    _tag: "StorageZone" as const,
    accessKey,
    name,
    region,
  })
);

const getMock = mock((_storageZone: unknown, path: string) => {
  const key = stripPath(path);
  const entry = backing.get(key);

  if (!entry) {
    return Promise.reject(new Error(`File not found: ${path}`));
  }

  return Promise.resolve(makeStorageFile(key, entry, false, false, path));
});

const listMock = mock((_storageZone: unknown, path: string) => {
  const directory = stripPath(path).replace(/\/+$/u, "");
  const prefix = directory ? `${directory}/` : "";
  const directories = new Set<string>();
  const entries: ReturnType<typeof makeStorageFile>[] = [];

  for (const [key, entry] of backing.entries()) {
    if (!key.startsWith(prefix)) {
      continue;
    }

    const childPath = key.slice(prefix.length);
    const childDirectoryIndex = childPath.indexOf("/");

    if (childDirectoryIndex === -1) {
      entries.push(makeStorageFile(key, entry, false, true));
      continue;
    }

    const directoryKey = `${prefix}${childPath.slice(0, childDirectoryIndex)}/`;

    if (!directories.has(directoryKey)) {
      directories.add(directoryKey);
      entries.push(
        makeStorageFile(
          directoryKey,
          {
            bytes: new Uint8Array(),
            checksum: null,
            contentType: "",
            lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          },
          true,
          true
        )
      );
    }
  }

  return Promise.resolve(entries);
});

const removeMock = mock(
  (
    _storageZone: unknown,
    path: string,
    _options?: { throwOnError?: boolean }
  ) => Promise.resolve(backing.delete(stripPath(path)))
);

const uploadMock = mock(
  async (
    _storageZone: unknown,
    path: string,
    stream: ReadableStream<Uint8Array>,
    options?: { contentType?: string }
  ) => {
    const bytes = await bytesFromStream(stream);
    backing.set(stripPath(path), {
      bytes,
      checksum: nextChecksum(),
      contentType: options?.contentType ?? "application/octet-stream",
      lastChanged: new Date("2024-01-01T00:00:00.000Z"),
    });

    return true;
  }
);

mock.module("@bunny.net/storage-sdk", () => ({
  file: {
    download: downloadMock,
    get: getMock,
    list: listMock,
    remove: removeMock,
    upload: uploadMock,
  },
  regions: {
    StorageRegion: {
      Falkenstein: "de",
      Johannesburg: "jh",
      London: "uk",
      LosAngeles: "la",
      NewYork: "ny",
      SaoPaulo: "br",
      Singapore: "sg",
      Stockholm: "se",
      Sydney: "syd",
    },
  },
  zone: {
    connect_with_accesskey: connectWithAccessKeyMock,
    name: (storageZone: { name: string }) => storageZone.name,
  },
}));

const { bunnyStorage, mapBunnyStorageError } =
  await import("../src/bunny-storage/index.js");

beforeEach(() => {
  backing.clear();
  checksumCounter = 0;
  connectWithAccessKeyMock.mockClear();
  downloadMock.mockClear();
  getMock.mockClear();
  listMock.mockClear();
  removeMock.mockClear();
  uploadMock.mockClear();
  delete process.env.BUNNY_STORAGE_ZONE;
  delete process.env.BUNNY_STORAGE_ACCESS_KEY;
  delete process.env.BUNNY_STORAGE_REGION;
  delete process.env.STORAGE_ZONE;
  delete process.env.STORAGE_ACCESS_KEY;
  delete process.env.STORAGE_REGION;
});

afterEach(() => {
  backing.clear();
});

// A `get()` that answers from `backing`, or rejects like a missing file.
const backingGet = (_storageZone: unknown, path: string) => {
  const key = stripPath(path);
  const entry = backing.get(key);

  if (!entry) {
    return Promise.reject(new Error(`File not found: ${path}`));
  }

  return Promise.resolve(makeStorageFile(key, entry, false, false, path));
};

const uploadsAdapter = () =>
  bunnyStorage({ accessKey: "key", region: "de", zone: "uploads" });

describe("bunnyStorage adapter", () => {
  test("missing credentials throw at construction", () => {
    expect(() => bunnyStorage()).toThrow(/missing credentials/u);
  });

  test("constructs from env fallbacks", () => {
    process.env.BUNNY_STORAGE_ZONE = "uploads";
    process.env.BUNNY_STORAGE_ACCESS_KEY = "key";
    process.env.BUNNY_STORAGE_REGION = "de";
    const adapter = bunnyStorage();
    expect(adapter.name).toBe("bunny-storage");
    expect(adapter.zone).toBe("uploads");
    expect(connectWithAccessKeyMock).toHaveBeenCalledWith(
      "de",
      "uploads",
      "key"
    );
  });

  test("rejects unsupported regions", () => {
    expect(() =>
      bunnyStorage({
        accessKey: "key",
        region: "mars" as never,
        zone: "uploads",
      })
    ).toThrow(/unsupported region/u);
    expect(() =>
      bunnyStorage({
        accessKey: "key",
        region: "mars" as never,
        zone: "uploads",
      })
    ).toThrow(expect.objectContaining({ code: "Invalid" }));
  });

  test("upload writes through the Bunny SDK and rounds-trips metadata", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    const result = await files.upload("docs/a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result).toEqual({
      contentType: "text/plain",
      etag: "checksum-1",
      key: "docs/a.txt",
      lastModified: new Date("2024-01-01T00:00:00.000Z").getTime(),
      size: 5,
    });
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(uploadMock.mock.calls[0]?.[1]).toBe("/docs/a.txt");
    expect(uploadMock.mock.calls[0]?.[3]).toEqual({
      contentType: "text/plain",
    });
    expect(getMock.mock.calls[0]?.[1]).toBe("/docs/a.txt");
  });

  describe("abort signal", () => {
    test("a buffered body is sent in slices and arrives intact", async () => {
      const body = new Uint8Array(200 * 1024).map((_, i) => i % 251);
      await uploadsAdapter().upload("big.bin", body);
      expect(backing.get("big.bin")?.bytes).toEqual(body);
    });

    test("aborting an upload mid-body errors the request body so nothing lands", async () => {
      let cancelled: unknown;

      const body = new ReadableStream<Uint8Array>({
        cancel(reason) {
          cancelled = reason;
        },
        pull(controller) {
          controller.enqueue(new Uint8Array([1]));

          // then stall, like a slow client body
          return Promise.withResolvers<undefined>().promise;
        },
      });

      const controller = new AbortController();

      const pending = uploadsAdapter().upload("a.bin", body, {
        signal: controller.signal,
      });

      await Bun.sleep(5);
      controller.abort(new Error("stop"));
      await expect(pending).rejects.toMatchObject({
        aborted: true,
        code: "Provider",
        message: "Operation aborted: stop",
      });
      expect(cancelled).toBeDefined();
      expect(backing.has("a.bin")).toBe(false);
      expect(getMock).not.toHaveBeenCalled();
    });

    test("an aborted download rejects as aborted", async () => {
      backing.set("a.txt", {
        bytes: new TextEncoder().encode("hello"),
        checksum: "c",
        contentType: "text/plain",
        lastChanged: new Date(),
      });
      const controller = new AbortController();
      controller.abort(new Error("stop"));
      await expect(
        uploadsAdapter().download("a.txt", { signal: controller.signal })
      ).rejects.toMatchObject({ aborted: true });
    });

    test("a streamed download errors once its signal aborts", async () => {
      backing.set("a.txt", {
        bytes: new TextEncoder().encode("hello"),
        checksum: "c",
        contentType: "text/plain",
        lastChanged: new Date(),
      });
      // A response body still arriving: one chunk, then nothing yet.
      downloadMock.mockImplementationOnce(() =>
        Promise.resolve({
          length: 5,
          response: new Response(),
          stream: new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new TextEncoder().encode("he"));

              return Promise.withResolvers<undefined>().promise;
            },
          }),
        })
      );
      const controller = new AbortController();

      const file = await uploadsAdapter().download("a.txt", {
        as: "stream",
        signal: controller.signal,
      });

      controller.abort(new Error("stop"));
      await expect(new Response(file.stream()).text()).rejects.toThrow("stop");
    });

    test("a download with an unaborted signal reads the whole body", async () => {
      backing.set("a.txt", {
        bytes: new TextEncoder().encode("hello"),
        checksum: "c",
        contentType: "text/plain",
        lastChanged: new Date(),
      });
      const { signal } = new AbortController();
      const file = await uploadsAdapter().download("a.txt", { signal });
      expect(await file.text()).toBe("hello");
    });

    test("an aborted copy rejects as aborted and writes nothing", async () => {
      backing.set("a.txt", {
        bytes: new TextEncoder().encode("hello"),
        checksum: "c",
        contentType: "text/plain",
        lastChanged: new Date(),
      });
      const controller = new AbortController();
      controller.abort(new Error("stop"));
      await expect(
        uploadsAdapter().copy("a.txt", "b.txt", { signal: controller.signal })
      ).rejects.toMatchObject({ aborted: true });
      expect(backing.has("b.txt")).toBe(false);
    });
  });

  test("upload falls back to local metadata when the head round-trip fails", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    // Force the post-upload `get()` to reject without affecting the upload
    // itself. The adapter should still return a sensible UploadResult.
    let getCalls = 0;
    getMock.mockImplementation((zone: unknown, path: string) => {
      getCalls += 1;

      if (getCalls === 1) {
        return Promise.reject(new Error("transient network blip"));
      }

      return backingGet(zone, path);
    });

    try {
      const result = await files.upload("docs/a.txt", "hello", {
        contentType: "text/plain",
      });

      expect(result).toEqual({
        contentType: "text/plain",
        key: "docs/a.txt",
        size: 5,
      });
      expect(result.etag).toBeUndefined();
      expect(result.lastModified).toBeUndefined();
    } finally {
      getMock.mockImplementation(backingGet);
    }
  });

  test("upload rejects unsupported cacheControl and metadata", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(
      files.upload("a.txt", "hi", { cacheControl: "max-age=60" })
    ).rejects.toMatchObject({ code: "Unsupported" });
    await expect(
      files.upload("a.txt", "hi", { metadata: { owner: "me" } })
    ).rejects.toMatchObject({ code: "Unsupported" });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  test("download, stream download, head, and exists expose file fields", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.txt", "hello", { contentType: "text/plain" });

    const downloaded = await files.download("a.txt");
    expect(await downloaded.text()).toBe("hello");
    expect(downloaded.type).toBe("text/plain");
    expect(downloaded.etag).toBe("checksum-1");

    const streamed = await files.download("a.txt", { as: "stream" });
    expect(await new Response(streamed.stream()).text()).toBe("hello");

    const headed = await files.head("a.txt");
    expect(headed.size).toBe(5);
    expect(headed.contentType).toBe("text/plain");
    expect(headed).not.toHaveProperty("text");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("list supports prefix, limit, and numeric cursor over Bunny directory listings", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("docs/a.txt", "a");
    await files.upload("docs/b.txt", "b");
    await files.upload("images/c.txt", "c");

    const first = await files.list({ limit: 1, prefix: "docs/" });
    expect(first.items.map((item) => item.key)).toEqual(["docs/a.txt"]);
    expect(first.cursor).toBe("1");

    const second = await files.list({
      cursor: first.cursor,
      limit: 1,
      prefix: "docs/",
    });

    expect(second.items.map((item) => item.key)).toEqual(["docs/b.txt"]);
    expect(second.cursor).toBeUndefined();
  });

  test("list only returns immediate files from Bunny directory listings", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("docs/2024/a.txt", "a");

    const result = await files.list({ prefix: "docs/" });

    expect(result.items.map((item) => item.key)).toEqual([]);
    expect(listMock.mock.calls.at(-1)?.[1]).toBe("/docs/");
  });

  test("copy is read-then-write", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.txt", "hello", { contentType: "text/plain" });
    await files.copy("a.txt", "b.txt");
    const copied = await files.download("b.txt");
    expect(await copied.text()).toBe("hello");
    expect(uploadMock).toHaveBeenCalledTimes(2);
  });

  test("delete delegates to remove and is idempotent", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.txt", "hello");
    getMock.mockClear();
    await files.delete("a.txt");
    // A successful remove needs no probe.
    expect(getMock).not.toHaveBeenCalled();
    // `remove` resolves false for the now-missing key; the probe's NotFound
    // makes the second delete an idempotent no-op.
    await files.delete("a.txt");
    expect(removeMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenCalledTimes(1);
    await expect(files.download("a.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("delete surfaces a rejected delete of a file that still exists", async () => {
    // The SDK's `remove` resolves `response.ok` (false) on 401/403/5xx
    // instead of throwing; that must not read as a successful delete.
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "read-only",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.txt", "hello");
    removeMock.mockImplementationOnce(() => Promise.resolve(false));
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("still exists"),
    });
    expect(backing.has("a.txt")).toBe(true);
  });

  test("delete asks the SDK to throw on HTTP errors and classifies them", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "read-only",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.txt", "hello");
    // A 401 (wrong or read-only key) is a definitive refusal, not a retried
    // Provider failure — and no probe is needed to find that out.
    removeMock.mockImplementationOnce(() =>
      Promise.reject(new Error("Unauthorized access to storage zone: uploads"))
    );
    getMock.mockClear();
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    expect(removeMock.mock.calls.at(-1)?.[2]).toEqual({ throwOnError: true });
    expect(getMock).not.toHaveBeenCalled();
    // A 404 is an idempotent success.
    removeMock.mockImplementationOnce(() =>
      Promise.reject(new Error("File not found: /uploads/gone.txt"))
    );
    await expect(files.delete("gone.txt")).resolves.toBeUndefined();
    // Anything else (403/5xx: "unknown error") stays a retryable Provider.
    removeMock.mockImplementationOnce(() =>
      Promise.reject(
        new Error("An unknown error has occurred during the request.")
      )
    );
    await expect(
      new Files({
        adapter: bunnyStorage({
          accessKey: "k",
          region: "de",
          zone: "uploads",
        }),
        retries: 0,
      }).delete("a.txt")
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("delete surfaces the probe's error when remove fails", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "bad",
        region: "de",
        zone: "uploads",
      }),
    });

    removeMock.mockImplementationOnce(() => Promise.resolve(false));
    getMock.mockImplementationOnce(() =>
      Promise.reject(new Error("Unauthorized access to storage zone: uploads"))
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("keys with dot segments are rejected before any Storage API call", async () => {
    // The SDK sets `url.pathname`, which resolves dot segments: `.` / `a/..`
    // would DELETE the zone root and `x/.` the directory `x/`.
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("x/keep.txt", "keep");
    uploadMock.mockClear();

    const rejected = expect.objectContaining({
      code: "Invalid",
      message: expect.stringContaining(
        "must not contain . or .. path segments"
      ),
      // Deterministic: `retries` must not re-send it.
      permanent: true,
    });

    for (const key of [".", "..", "a/..", "x/.", "%2e%2E", "a/.%2e/b"]) {
      // eslint-disable-next-line no-await-in-loop -- each key's rejections are asserted in turn
      await expect(files.delete(key)).rejects.toEqual(rejected);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.download(key)).rejects.toEqual(rejected);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.head(key)).rejects.toEqual(rejected);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.exists(key)).rejects.toEqual(rejected);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.upload(key, "x")).rejects.toEqual(rejected);
      // eslint-disable-next-line no-await-in-loop -- see above
      await expect(files.copy("x/keep.txt", key)).rejects.toEqual(rejected);
    }

    expect(removeMock).not.toHaveBeenCalled();
    expect(uploadMock).not.toHaveBeenCalled();
    expect(backing.has("x/keep.txt")).toBe(true);
    // Dots inside a segment are ordinary characters.
    await files.upload("a/.hidden/..x", "ok");
    expect(backing.has("a/.hidden/..x")).toBe(true);
  });

  test("keys with %, \\ or tabs address the object they name", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    // The SDK puts the path into a URL unencoded: `%20` was sent as an
    // escaped space, `\` as a `/` and a tab dropped, so each of these keys
    // was written under (and read back as) another name.
    const keys = [
      "docs/a%20b.txt",
      "docs/50%.txt",
      "docs/a\\b.txt",
      "docs/a\tb",
    ];

    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop -- each key's round trip is asserted in turn
      await files.upload(key, key);
      expect(backing.has(key)).toBe(true);
      // eslint-disable-next-line no-await-in-loop -- see above
      const info = await files.head(key);
      expect(info.key).toBe(key);
      // eslint-disable-next-line no-await-in-loop -- see above
      const file = await files.download(key);
      // eslint-disable-next-line no-await-in-loop -- see above
      expect(await file.text()).toBe(key);
    }

    const listed = await files.list({ prefix: "docs/" });
    expect(listed.items.map((item) => item.key).toSorted()).toEqual(
      keys.toSorted()
    );
    await files.copy("docs/a%20b.txt", "docs/c%2Fd.txt");
    expect(backing.has("docs/c%2Fd.txt")).toBe(true);
    await files.delete("docs/50%.txt");
    expect(backing.has("docs/50%.txt")).toBe(false);
  });

  test("url requires publicBaseUrl and rejects content-disposition overrides", async () => {
    const privateFiles = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(privateFiles.url("a.txt")).rejects.toMatchObject({
      code: "Unsupported",
    });

    const publicFiles = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        publicBaseUrl: "https://cdn.example.com/uploads/",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(publicFiles.url("a.txt")).resolves.toBe(
      "https://cdn.example.com/uploads/a.txt"
    );
    await expect(
      publicFiles.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({ code: "Unsupported" });
    await expectDispositionRefusal(
      publicFiles.url("a.txt", { responseContentDisposition: "attachment" })
    );
    // A permanent CDN link can't expire, so an explicit `expiresIn` is refused.
    await expect(
      publicFiles.url("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("expiresIn"),
    });
    expect(publicFiles.capabilities.publicUrl).toBe(true);
  });

  test("capabilities declare no signing and no server-side copy", () => {
    const { capabilities } = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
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

  test("signedUploadUrl throws", async () => {
    const adapter = bunnyStorage({
      accessKey: "key",
      region: "de",
      zone: "uploads",
    });

    const files = new Files({ adapter });
    await expect(
      adapter.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({ code: "Unsupported" });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({ code: "Unsupported" });
  });

  test("constructs from STORAGE_* aliases used in the Bunny SDK README", () => {
    process.env.STORAGE_ZONE = "uploads";
    process.env.STORAGE_ACCESS_KEY = "key";
    process.env.STORAGE_REGION = "de";
    const adapter = bunnyStorage();
    expect(adapter.zone).toBe("uploads");
    expect(connectWithAccessKeyMock).toHaveBeenCalledWith(
      "de",
      "uploads",
      "key"
    );
  });

  test("explicit options override env vars", () => {
    process.env.BUNNY_STORAGE_ZONE = "from-env";
    process.env.BUNNY_STORAGE_ACCESS_KEY = "env-key";
    process.env.BUNNY_STORAGE_REGION = "ny";
    bunnyStorage({
      accessKey: "explicit-key",
      region: "de",
      zone: "explicit-zone",
    });
    expect(connectWithAccessKeyMock).toHaveBeenCalledWith(
      "de",
      "explicit-zone",
      "explicit-key"
    );
  });

  test("client option bypasses zone/accessKey/region resolution", () => {
    const customClient = {
      _tag: "StorageZone",
      accessKey: "from-client",
      name: "custom-zone",
      region: "ny",
    } as never;

    const adapter = bunnyStorage({
      client: customClient,
    });

    expect(adapter.zone).toBe("custom-zone");
    expect(adapter.raw).toBe(customClient);
    expect(connectWithAccessKeyMock).not.toHaveBeenCalled();
  });

  test("upload accepts a Uint8Array body", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    const bytes = new TextEncoder().encode("binary-payload");
    const result = await files.upload("bin.dat", bytes);
    expect(result.size).toBe(bytes.byteLength);
    expect(result.contentType).toBe("application/octet-stream");
    expect(uploadMock.mock.calls[0]?.[3]).toEqual({
      contentType: "application/octet-stream",
    });
  });

  test("upload accepts an ArrayBuffer body", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    const ab = new TextEncoder().encode("from-arraybuffer").buffer;
    const result = await files.upload("ab.dat", ab);
    expect(result.size).toBe(ab.byteLength);
  });

  test("upload accepts a Blob and inherits its content type", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    const blob = new Blob(["from-blob"], { type: "text/markdown" });
    const result = await files.upload("note.md", blob);
    expect(result.contentType).toBe("text/markdown");
    expect(result.size).toBe(blob.size);
  });

  test("upload accepts a ReadableStream of unknown length, head fills the final size", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    const payload = new TextEncoder().encode("streamed-payload");

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    });

    const result = await files.upload("stream.dat", stream);
    expect(result.size).toBe(payload.byteLength);
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  test("a refused upload lets go of its source", async () => {
    uploadMock.mockImplementationOnce((_zone, _path, stream) =>
      refuseUpload(stream)
    );
    const files = new Files({ adapter: uploadsAdapter(), retries: 0 });
    await expectSourceReleased((source) => files.upload("s.dat", source));
  });

  test("a refused copy closes the download it was reading", async () => {
    await uploadsAdapter().upload("a.txt", "a");
    const entry = await getMock(undefined, "/a.txt");
    const cancel = mock();
    getMock.mockImplementationOnce(() =>
      Promise.resolve({
        ...entry,
        data: async () => ({
          ...(await entry.data()),
          stream: new ReadableStream<Uint8Array>({ cancel }),
        }),
      })
    );
    uploadMock.mockImplementationOnce(() => Promise.reject(new Error("403")));
    await expect(
      uploadsAdapter().copy("a.txt", "b.txt")
    ).rejects.toBeInstanceOf(FilesError);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  test("a stream upload whose follow-up lookup fails reports the bytes sent", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    getMock.mockImplementationOnce(() =>
      Promise.reject(new Error("lookup unavailable"))
    );
    expect(
      await files.upload("stream.dat", new Blob(["hello"]).stream(), {
        contentType: "text/plain",
      })
    ).toEqual({ contentType: "text/plain", key: "stream.dat", size: 5 });
  });

  test("upload accepts an empty metadata object", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(
      files.upload("a.txt", "hi", { metadata: {} })
    ).resolves.toMatchObject({ key: "a.txt" });
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  test("download maps a missing key to NotFound", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(files.download("missing.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("head maps a missing key to NotFound", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(files.head("missing.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("a retried move sends the file once and repeats only the delete", async () => {
    const files = new Files({
      adapter: uploadsAdapter(),
      retries: { backoff: () => 0, max: 2 },
    });

    const outage = Object.assign(new Error("upstream error"), { status: 500 });

    // The first delete removes the file, but its response is an error.
    removeMock.mockImplementationOnce((_zone, path) => {
      backing.delete(stripPath(path));

      return Promise.reject(outage);
    });
    await files.upload("a.txt", "a");
    uploadMock.mockClear();
    await files.move("a.txt", "b.txt");
    expect([...backing.keys()]).toEqual(["b.txt"]);
    expect(uploadMock).toHaveBeenCalledTimes(1);

    // The first delete is refused.
    removeMock.mockImplementationOnce(() => Promise.reject(outage));
    uploadMock.mockClear();
    await files.move("b.txt", "c.txt");
    expect([...backing.keys()]).toEqual(["c.txt"]);
    expect(uploadMock).toHaveBeenCalledTimes(1);
  });

  test("a move between two spellings of one path keeps the file", async () => {
    const files = new Files({ adapter: { ...uploadsAdapter() } });
    await files.upload("a/b.txt", "a");
    uploadMock.mockClear();
    await files.move("a/b.txt", "/a/b.txt");
    expect([...backing.keys()]).toEqual(["a/b.txt"]);
    expect(uploadMock).not.toHaveBeenCalled();
    expect(removeMock).not.toHaveBeenCalled();

    await expect(files.move("nope.txt", "/nope.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("move() on the adapter itself copies and deletes", async () => {
    const adapter = uploadsAdapter();
    await adapter.upload("a.txt", "a");
    await adapter.move?.("a.txt", "b.txt");
    expect([...backing.keys()]).toEqual(["b.txt"]);
  });

  test("copy maps a missing source to NotFound", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(files.copy("missing.txt", "dest.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  test("copy preserves the source content type", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("a.bin", "payload", { contentType: "image/png" });
    uploadMock.mockClear();
    await files.copy("a.bin", "b.bin");
    expect(uploadMock).toHaveBeenCalledTimes(1);
    expect(uploadMock.mock.calls[0]?.[3]).toEqual({ contentType: "image/png" });
  });

  test("url URL-encodes special characters in the key", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        publicBaseUrl: "https://cdn.example.com/uploads/",
        region: "de",
        zone: "uploads",
      }),
    });

    await expect(files.url("folder name/file (1).png")).resolves.toBe(
      "https://cdn.example.com/uploads/folder%20name/file%20(1).png"
    );
  });

  test("list with no prefix lists the storage zone root", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("top.txt", "x");
    await files.upload("docs/nested.txt", "y");
    listMock.mockClear();
    const result = await files.list();
    expect(listMock.mock.calls.at(-1)?.[1]).toBe("/");
    expect(result.items.map((item) => item.key)).toEqual(["top.txt"]);
  });

  test("list with a prefix that doesn't end in slash falls back to the parent directory", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("docs/alpha.txt", "a");
    await files.upload("docs/beta.txt", "b");
    listMock.mockClear();
    const result = await files.list({ prefix: "docs/al" });
    expect(listMock.mock.calls.at(-1)?.[1]).toBe("/docs");
    expect(result.items.map((item) => item.key)).toEqual(["docs/alpha.txt"]);
  });

  test("list returns no items when prefix matches nothing", async () => {
    const files = new Files({
      adapter: bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      }),
    });

    await files.upload("docs/a.txt", "a");
    const result = await files.list({ prefix: "videos/" });
    expect(result.items).toEqual([]);
    expect(result.cursor).toBeUndefined();
  });

  test("mapBunnyStorageError classifies the SDK's Unauthorized message", () => {
    const mapped = mapBunnyStorageError(
      new Error("Unauthorized access to storage zone: uploads")
    );

    expect(mapped.code).toBe("Unauthorized");
    expect(mapped.cause).toBeInstanceOf(Error);
  });

  test("mapBunnyStorageError passes FilesError through unchanged", () => {
    const original = new FilesError("Conflict", "already exists");
    const mapped = mapBunnyStorageError(original);
    expect(mapped).toBe(original);
  });

  test("adapter exposes name, zone, and raw client", () => {
    const adapter = bunnyStorage({
      accessKey: "key",
      region: "de",
      zone: "uploads",
    });

    expect(adapter.name).toBe("bunny-storage");
    expect(adapter.zone).toBe("uploads");
    expect(adapter.raw).toMatchObject({
      _tag: "StorageZone",
      name: "uploads",
      region: "de",
    });
  });

  test("head returns just the object name when the SDK reports an empty path", async () => {
    // The Bunny API can return `Path: "/"` for files at the storage-zone
    // root; after stripping the leading slash, `path` is empty and
    // `keyFromStorageFile` should fall back to `objectName`.
    const realGet = getMock.getMockImplementation();
    getMock.mockImplementation(() =>
      Promise.resolve({
        _tag: "StorageFile" as const,
        checksum: "etag-root",
        contentType: "text/plain",
        data: () =>
          Promise.resolve({
            length: 3,
            response: new Response("hey"),
            stream: new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new TextEncoder().encode("hey"));
                controller.close();
              },
            }),
          }),
        dateCreated: new Date("2024-01-01T00:00:00.000Z"),
        guid: "g",
        isDirectory: false,
        lastChanged: new Date("2024-01-01T00:00:00.000Z"),
        length: 3,
        objectName: "root.txt",
        path: "/",
        replicatedZones: null,
        serverId: 1,
        storageZoneId: 1,
        storageZoneName: "uploads",
        userId: "u",
      })
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const stored = await adapter.head("root.txt");
      expect(stored.key).toBe("root.txt");
    } finally {
      if (realGet) {
        getMock.mockImplementation(realGet);
      }
    }
  });

  test("list strips the storage-zone prefix from Bunny's Path field", async () => {
    // Bunny's real listing API returns each entry with `Path: "/<zone>/<dir>/"`
    // (zone-prefixed, trailing slash) and `ObjectName: "file.txt"`. The
    // adapter strips the zone segment so the key returned to callers is
    // relative to the storage zone.
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.resolve([
        {
          _tag: "StorageFile" as const,
          checksum: "etag-nested",
          contentType: "text/plain",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g1",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 4,
          objectName: "file.txt",
          path: "/uploads/docs/",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
        {
          _tag: "StorageFile" as const,
          checksum: "etag-root",
          contentType: "text/plain",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g2",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 2,
          objectName: "root.txt",
          path: "/uploads/",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
      ])
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const result = await adapter.list();
      expect(result.items.map((item) => item.key)).toEqual([
        "docs/file.txt",
        "root.txt",
      ]);
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });

  test("keyFromStorageFile clears the directory when Path equals the zone with no trailing slash", async () => {
    // Defensive: real Bunny always returns `Path: "/<zone>/"` with a
    // trailing slash, but if it ever omitted the slash we should still
    // treat the entry as living at the zone root.
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.resolve([
        {
          _tag: "StorageFile" as const,
          checksum: "etag-zone-no-slash",
          contentType: "text/plain",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g4",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 2,
          objectName: "loose.txt",
          path: "/uploads",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
      ])
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const result = await adapter.list();
      expect(result.items.map((item) => item.key)).toEqual(["loose.txt"]);
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });

  test("keyFromStorageFile returns the directory when ObjectName is missing", async () => {
    // Defensive: if Bunny ever returned an entry with an empty
    // `ObjectName` (e.g. a directory marker), fall back to the directory
    // portion of the key rather than producing an empty string.
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.resolve([
        {
          _tag: "StorageFile" as const,
          checksum: null,
          contentType: "",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g5",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 0,
          objectName: "",
          path: "/uploads/docs/",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
      ])
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const result = await adapter.list();
      expect(result.items.map((item) => item.key)).toEqual(["docs"]);
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });

  test("keyFromStorageFile keeps the filename when it equals the parent directory name", async () => {
    // Regression: when a file legitimately shares its name with its
    // containing directory (e.g. `docs/somename/somename`), the adapter
    // must still return the full key. An earlier defensive branch keyed
    // off `directory.endsWith('/<objectName>')` and false-positively
    // collapsed this case to `docs/somename`. The fix keys off whether
    // Bunny's `Path` had a trailing slash instead.
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.resolve([
        {
          _tag: "StorageFile" as const,
          checksum: "etag-same-name",
          contentType: "text/plain",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g6",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 3,
          objectName: "somename",
          path: "/uploads/docs/somename/",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
      ])
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const result = await adapter.list();
      expect(result.items.map((item) => item.key)).toEqual([
        "docs/somename/somename",
      ]);
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });

  test("keyFromStorageFile tolerates a Path that already contains the object name", async () => {
    // Defensive coverage for the `directory.endsWith('/' + name)` branch:
    // if a Bunny endpoint ever returns `Path` as `/<zone>/<dir>/<name>`
    // (i.e. the full key) the adapter must not duplicate `ObjectName` on
    // the end.
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.resolve([
        {
          _tag: "StorageFile" as const,
          checksum: "etag-fullpath",
          contentType: "text/plain",
          data: () => Promise.reject(new Error("body not exercised")),
          dateCreated: new Date("2024-01-01T00:00:00.000Z"),
          guid: "g3",
          isDirectory: false,
          lastChanged: new Date("2024-01-01T00:00:00.000Z"),
          length: 4,
          objectName: "file.txt",
          path: "/uploads/docs/file.txt",
          replicatedZones: null,
          serverId: 1,
          storageZoneId: 1,
          storageZoneName: "uploads",
          userId: "u",
        },
      ])
    );

    try {
      const adapter = bunnyStorage({
        accessKey: "key",
        region: "de",
        zone: "uploads",
      });

      const result = await adapter.list();
      expect(result.items.map((item) => item.key)).toEqual(["docs/file.txt"]);
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });

  test("mapBunnyStorageError reads `code` directly when the source error exposes one", () => {
    const mapped = mapBunnyStorageError({
      code: "NotFound",
      message: "object missing",
    });

    expect(mapped.code).toBe("NotFound");
    expect(mapped.message).toBe("object missing");
  });

  test("mapBunnyStorageError classifies by a numeric `status` or `statusCode`", () => {
    expect(mapBunnyStorageError({ message: "gone", status: 404 }).code).toBe(
      "NotFound"
    );
    expect(
      mapBunnyStorageError({ message: "denied", statusCode: 401 }).code
    ).toBe("Unauthorized");
  });

  test("mapBunnyStorageError handles non-object errors via the optional-chain short-circuit", () => {
    // Exercises the `e?.code` / `e?.message` short-circuit branch when the
    // thrown value isn't an object (the SDK should never do this, but it's
    // cheap to harden the extractor).
    const fromString = mapBunnyStorageError("plain string error");
    expect(fromString).toBeInstanceOf(FilesError);
    expect(fromString.code).toBe("Provider");
    const fromNull = mapBunnyStorageError(null);
    expect(fromNull.code).toBe("Provider");
  });

  test("mapBunnyStorageError classifies conflict/precondition messages as Conflict", () => {
    const fromConflict = mapBunnyStorageError(new Error("Conflict on write"));
    expect(fromConflict.code).toBe("Conflict");

    const fromPrecondition = mapBunnyStorageError(
      new Error("Precondition failed")
    );

    expect(fromPrecondition.code).toBe("Conflict");
  });

  test("mapBunnyStorageError doesn't read the key in the SDK's templates as the cause", () => {
    // 0.3.2 interpolates the key into the 400 template.
    for (const key of ["not found.txt", "forbidden/conflict.txt"]) {
      expect(
        mapBunnyStorageError(
          new Error(`Bad request for ${key}: invalid path or checksum.`)
        ).code
      ).toBe("Provider");
    }

    expect(
      mapBunnyStorageError(new Error("File not found: forbidden.txt")).code
    ).toBe("NotFound");
    expect(
      mapBunnyStorageError(
        new Error("Unauthorized access to storage zone: conflict-zone")
      ).code
    ).toBe("Unauthorized");
    // Messages outside the SDK's templates keep the keyword match.
    expect(mapBunnyStorageError(new Error("Object not found")).code).toBe(
      "NotFound"
    );
    expect(mapBunnyStorageError(new Error("Forbidden")).code).toBe(
      "Unauthorized"
    );
  });

  test("delete wraps SDK-thrown errors in a FilesError", async () => {
    const realRemove = removeMock.getMockImplementation();
    removeMock.mockImplementation(() =>
      Promise.reject(new Error("Unauthorized access to storage zone: uploads"))
    );

    try {
      const files = new Files({
        adapter: bunnyStorage({
          accessKey: "key",
          region: "de",
          zone: "uploads",
        }),
      });

      const promise = files.delete("a.txt");
      await expect(promise).rejects.toBeInstanceOf(FilesError);
      await expect(promise).rejects.toMatchObject({ code: "Unauthorized" });
    } finally {
      if (realRemove) {
        removeMock.mockImplementation(realRemove);
      }
    }
  });

  test("list wraps SDK-thrown errors in a FilesError", async () => {
    const realList = listMock.getMockImplementation();
    listMock.mockImplementation(() =>
      Promise.reject(new Error("Unauthorized access to storage zone: uploads"))
    );

    try {
      const files = new Files({
        adapter: bunnyStorage({
          accessKey: "key",
          region: "de",
          zone: "uploads",
        }),
      });

      const promise = files.list();
      await expect(promise).rejects.toBeInstanceOf(FilesError);
      await expect(promise).rejects.toMatchObject({ code: "Unauthorized" });
    } finally {
      if (realList) {
        listMock.mockImplementation(realList);
      }
    }
  });
});
