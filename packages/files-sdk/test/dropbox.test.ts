import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";

import type { Dropbox } from "dropbox";
import { DropboxResponseError } from "dropbox";

import { dropbox } from "../src/dropbox/index.js";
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

interface FakeFile {
  id: string;
  name: string;
  size: number;
  rev: string;
  serverModified: string;
  bytes: Buffer;
}

const STABLE_MODIFIED = "2024-01-02T03:04:05Z";
const STABLE_MODIFIED_MS = new Date(STABLE_MODIFIED).getTime();

let store: Map<string, FakeFile>;
let nextId = 0;

const newId = (): string => {
  nextId += 1;

  return `id:${nextId}`;
};

const keyFromPath = (path: string): string =>
  path.startsWith("/") ? path.slice(1) : path;

// Build a Dropbox-style discriminated error body from a stub summary string
// so the tag-walking classifier sees a representative shape for each case.
const parseSummaryToErrorBody = (summary: string): Record<string, unknown> => {
  if (summary.startsWith("path/")) {
    const leaf = summary.split("/")[1] ?? "other";

    return { ".tag": "path", path: { ".tag": leaf } };
  }

  if (summary.startsWith("path_lookup/")) {
    const leaf = summary.split("/")[1] ?? "other";

    return { ".tag": "path_lookup", path_lookup: { ".tag": leaf } };
  }

  if (summary.startsWith("invalid_access_token")) {
    return { ".tag": "invalid_access_token" };
  }

  if (summary.startsWith("expired_access_token")) {
    return { ".tag": "expired_access_token" };
  }

  if (summary.startsWith("missing_scope")) {
    return { ".tag": "missing_scope", required_scope: "files.content.read" };
  }

  return { ".tag": "other" };
};

const fileMetadataReference = (it: FakeFile, key: string) => ({
  ".tag": "file" as const,
  client_modified: it.serverModified,
  id: it.id,
  name: it.name,
  path_display: `/${key}`,
  path_lower: `/${key}`.toLowerCase(),
  rev: it.rev,
  server_modified: it.serverModified,
  size: it.size,
});

const fileMetadata = (it: FakeFile, key: string) => ({
  client_modified: it.serverModified,
  id: it.id,
  name: it.name,
  path_display: `/${key}`,
  path_lower: `/${key}`.toLowerCase(),
  rev: it.rev,
  server_modified: it.serverModified,
  size: it.size,
});

const makeFile = (key: string, bytes: Buffer): FakeFile => {
  const id = newId();
  const idx = key.lastIndexOf("/");
  const name = idx === -1 ? key : key.slice(idx + 1);

  return {
    bytes,
    id,
    name,
    rev: `rev-${id}`,
    serverModified: STABLE_MODIFIED,
    size: bytes.byteLength,
  };
};

const wrapResult = <T>(result: T) => ({ headers: {}, result, status: 200 });

const responseError = (
  status: number,
  errorBody: unknown
): DropboxResponseError<unknown> =>
  new DropboxResponseError(status, {}, errorBody);

const filesUploadMock = mock(
  (arg: { contents: Buffer; path: string; mode?: { ".tag": string } }) => {
    const key = keyFromPath(arg.path);
    const item = makeFile(key, Buffer.from(arg.contents));
    store.set(key, item);

    return Promise.resolve(wrapResult(fileMetadata(item, key)));
  }
);

const filesDownloadMock = mock((arg: { path: string }) => {
  const key = keyFromPath(arg.path);
  const it = store.get(key);

  if (!it) {
    return Promise.reject(
      responseError(409, {
        error: { ".tag": "path", path: { ".tag": "not_found" } },
        error_summary: "path/not_found/",
      })
    );
  }

  // Mimic SDK by attaching fileBinary onto the result.
  const meta: Record<string, unknown> = {
    ...fileMetadata(it, key),
    fileBinary: it.bytes,
  };

  return Promise.resolve(wrapResult(meta));
});

// A key that prefixes stored files is a folder in this fake.
const isFolderKey = (key: string): boolean =>
  key === "" || [...store.keys()].some((k) => k.startsWith(`${key}/`));

const conflictError = (leaf: "file" | "folder") =>
  responseError(409, {
    error: {
      ".tag": "to",
      to: { ".tag": "conflict", conflict: { ".tag": leaf } },
    },
    error_summary: `to/conflict/${leaf}/`,
  });

const filesGetMetadataMock = mock((arg: { path: string }) => {
  const key = keyFromPath(arg.path);
  const it = store.get(key);

  if (!it && isFolderKey(key)) {
    return Promise.resolve(
      wrapResult({ ".tag": "folder", id: `folder-${key}`, name: key })
    );
  }

  if (!it) {
    return Promise.reject(
      responseError(409, {
        error: { ".tag": "path", path: { ".tag": "not_found" } },
        error_summary: "path/not_found/",
      })
    );
  }

  return Promise.resolve(wrapResult(fileMetadataReference(it, key)));
});

const filesDeleteV2Mock = mock((arg: { path: string }) => {
  const key = keyFromPath(arg.path);
  const it = store.get(key);

  if (!it && isFolderKey(key)) {
    // Like Dropbox: deleting a folder removes everything under it.
    for (const k of store.keys()) {
      if (key === "" || k.startsWith(`${key}/`)) {
        store.delete(k);
      }
    }

    return Promise.resolve(wrapResult({ metadata: { ".tag": "folder" } }));
  }

  if (!it) {
    return Promise.reject(
      responseError(409, {
        error: { ".tag": "path_lookup", path_lookup: { ".tag": "not_found" } },
        error_summary: "path_lookup/not_found/",
      })
    );
  }

  store.delete(key);

  return Promise.resolve(
    wrapResult({ metadata: fileMetadataReference(it, key) })
  );
});

const filesCopyV2Mock = mock((arg: { from_path: string; to_path: string }) => {
  const fromKey = keyFromPath(arg.from_path);
  const toKey = keyFromPath(arg.to_path);
  const src = store.get(fromKey);

  if (!src) {
    return Promise.reject(
      responseError(409, {
        error: {
          ".tag": "from_lookup",
          from_lookup: { ".tag": "not_found" },
        },
        error_summary: "from_lookup/not_found/",
      })
    );
  }

  if (store.has(toKey)) {
    return Promise.reject(conflictError("file"));
  }

  if (isFolderKey(toKey)) {
    return Promise.reject(conflictError("folder"));
  }

  const copy = makeFile(toKey, src.bytes);
  store.set(toKey, copy);

  return Promise.resolve(
    wrapResult({ metadata: fileMetadataReference(copy, toKey) })
  );
});

const folderMetadataReference = (name: string, pathKey: string) => ({
  ".tag": "folder" as const,
  id: `folder-${name}`,
  name,
  path_display: `/${pathKey}`,
  path_lower: `/${pathKey}`.toLowerCase(),
});

const filesListFolderMock = mock(
  (arg: { path: string; recursive?: boolean; limit?: number }) => {
    const root = arg.path === "" ? "" : keyFromPath(arg.path);

    if (arg.recursive === false) {
      // Immediate children: direct files plus one entry per subfolder.
      const entries: unknown[] = [];
      const folders = new Set<string>();

      for (const [k, it] of store) {
        if (root && !(k === root || k.startsWith(`${root}/`))) {
          continue;
        }

        const rest = root ? k.slice(root.length + 1) : k;
        const slash = rest.indexOf("/");

        if (slash === -1) {
          entries.push(fileMetadataReference(it, k));
        } else {
          folders.add(rest.slice(0, slash));
        }
      }

      for (const name of folders) {
        entries.push(
          folderMetadataReference(name, root ? `${root}/${name}` : name)
        );
      }

      return Promise.resolve(
        wrapResult({ cursor: "next-cursor", entries, has_more: false })
      );
    }

    const entries = [...store.entries()].flatMap(([k, it]) =>
      !root || k === root || k.startsWith(`${root}/`)
        ? [fileMetadataReference(it, k)]
        : []
    );

    return Promise.resolve(
      wrapResult({ cursor: "next-cursor", entries, has_more: false })
    );
  }
);

const filesListFolderContinueMock = mock((_arg: { cursor: string }) =>
  Promise.resolve(wrapResult({ cursor: "", entries: [], has_more: false }))
);

const filesGetTemporaryLinkMock = mock((arg: { path: string }) => {
  const key = keyFromPath(arg.path);
  const it = store.get(key);

  if (!it) {
    return Promise.reject(
      responseError(409, {
        error: { ".tag": "path", path: { ".tag": "not_found" } },
        error_summary: "path/not_found/",
      })
    );
  }

  return Promise.resolve(
    wrapResult({
      link: `https://content.dropboxapi.com/tmp/${it.id}`,
      metadata: fileMetadata(it, key),
    })
  );
});

const sharingCreateSharedLinkWithSettingsMock = mock(
  (arg: { path: string }) => {
    const key = keyFromPath(arg.path);
    const it = store.get(key);

    if (!it) {
      return Promise.reject(
        responseError(409, {
          error: { ".tag": "path", path: { ".tag": "not_found" } },
          error_summary: "path/not_found/",
        })
      );
    }

    return Promise.resolve(
      wrapResult({
        ".tag": "file",
        id: it.id,
        name: it.name,
        url: `https://www.dropbox.com/scl/fi/${it.id}?dl=0`,
      })
    );
  }
);

const filesUploadSessionStartMock = mock(
  (_arg: { close: boolean; contents: Buffer }) =>
    Promise.resolve(wrapResult({ session_id: "session-1" }))
);

const filesUploadSessionAppendV2Mock = mock(
  (_arg: {
    close: boolean;
    contents: Buffer;
    cursor: { offset: number; session_id: string };
  }) => Promise.resolve(wrapResult({}))
);

const filesUploadSessionFinishMock = mock(
  (arg: {
    commit: { path: string; mode?: { ".tag": string }; mute?: boolean };
    contents: Buffer;
    cursor: { offset: number; session_id: string };
  }) => {
    const key = keyFromPath(arg.commit.path);
    const item = makeFile(key, Buffer.from(arg.contents));
    store.set(key, item);

    return Promise.resolve(wrapResult(fileMetadata(item, key)));
  }
);

const fakeAuth = {
  getAccessToken: () => "static-tok",
  setAccessToken: () => {},
};

const fakeClient = {
  auth: fakeAuth,
  filesCopyV2: filesCopyV2Mock,
  filesDeleteV2: filesDeleteV2Mock,
  filesDownload: filesDownloadMock,
  filesGetMetadata: filesGetMetadataMock,
  filesGetTemporaryLink: filesGetTemporaryLinkMock,
  filesListFolder: filesListFolderMock,
  filesListFolderContinue: filesListFolderContinueMock,
  filesUpload: filesUploadMock,
  filesUploadSessionAppendV2: filesUploadSessionAppendV2Mock,
  filesUploadSessionFinish: filesUploadSessionFinishMock,
  filesUploadSessionStart: filesUploadSessionStartMock,
  sharingCreateSharedLinkWithSettings: sharingCreateSharedLinkWithSettingsMock,
} as unknown as Dropbox;

const baseOpts = { client: fakeClient };

// Each SDK route's second argument: the per-request transport options.
const requestOptions = (m: { mock: { calls: unknown[][] } }) =>
  m.mock.calls.map((call) => call[1]);

beforeEach(() => {
  store = new Map();
  nextId = 0;
  filesUploadMock.mockClear();
  filesDownloadMock.mockClear();
  filesGetMetadataMock.mockClear();
  filesDeleteV2Mock.mockClear();
  filesCopyV2Mock.mockClear();
  filesListFolderMock.mockClear();
  filesListFolderContinueMock.mockClear();
  filesGetTemporaryLinkMock.mockClear();
  sharingCreateSharedLinkWithSettingsMock.mockClear();
  filesUploadSessionStartMock.mockClear();
  filesUploadSessionAppendV2Mock.mockClear();
  filesUploadSessionFinishMock.mockClear();
});

afterEach(() => {
  // No-op — fetch is restored per-test where used.
});

const listedEntry = (path: string, tag: "file" | "folder" = "file") => ({
  ".tag": tag,
  client_modified: STABLE_MODIFIED,
  id: `id:${path}`,
  name: path.slice(path.lastIndexOf("/") + 1),
  path_display: path,
  path_lower: path.toLowerCase(),
  rev: "rev-1",
  server_modified: STABLE_MODIFIED,
  size: 3,
});

// Reads `store` at call time: it is reassigned per test.
const storedFileId = (key: string) => store.get(key)?.id;

describe("dropbox adapter", () => {
  test("missing auth throws at construction", () => {
    expect(() => dropbox({})).toThrow(/missing auth/iu);
    expect(() => dropbox({})).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("accessToken + refreshToken throws at construction", () => {
    expect(() =>
      dropbox({ accessToken: "x", appKey: "a", refreshToken: "r" })
    ).toThrow(/exactly one/iu);
    expect(() =>
      dropbox({ accessToken: "x", appKey: "a", refreshToken: "r" })
    ).toThrow(expect.objectContaining({ code: "Invalid" }));
  });

  test("refreshToken without appKey throws at construction", () => {
    expect(() => dropbox({ refreshToken: "r" })).toThrow(
      /refreshToken.*appKey/iu
    );
    expect(() => dropbox({ refreshToken: "r" })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("upload writes content with the right path", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });

    const result = await files.upload("docs/a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toMatch(/^rev-/u);
    expect(result.lastModified).toBe(STABLE_MODIFIED_MS);

    const [putCall] = filesUploadMock.mock.calls;
    expect(putCall?.[0]?.path).toBe("/docs/a.txt");
    expect(putCall?.[0]?.mode).toEqual({ ".tag": "overwrite" });
  });

  test("upload rejects metadata", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { metadata: { foo: "bar" } })
    ).rejects.toThrow(/metadata.*not supported/iu);
  });

  test("upload rejects cacheControl", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl.*not supported/iu);
  });

  test("upload with publicByDefault creates a shared link", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hello");
    expect(sharingCreateSharedLinkWithSettingsMock).toHaveBeenCalledTimes(1);
    const [arg] = sharingCreateSharedLinkWithSettingsMock.mock.calls;
    expect(arg?.[0]?.path).toBe("/a.txt");
  });

  test("upload accepts a ReadableStream and collects all chunks", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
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
    const f = await files.download("streamed.txt");
    expect(await f.text()).toBe("part-1-part-2");
  });

  test("upload accepts an ArrayBuffer", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const ab = new TextEncoder().encode("ab-body").buffer as ArrayBuffer;
    const r = await files.upload("ab.bin", ab);
    expect(r.size).toBe("ab-body".length);
  });

  test("upload accepts a Blob and inherits its type", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const blob = new Blob(["blob-body"], { type: "application/x-test" });
    const r = await files.upload("blob.dat", blob);
    expect(r.contentType).toBe("application/x-test");
    expect(r.size).toBe("blob-body".length);
  });

  test("download returns bytes and metadata", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("hi");
    expect(f.lastModified).toBe(STABLE_MODIFIED_MS);
    expect(f.etag).toMatch(/^rev-/u);
    // content-type is inferred from filename, not stored
    expect(f.type).toBe("text/plain; charset=utf-8");
  });

  test("download (stream) fetches via temporary link", async () => {
    const originalFetch = globalThis.fetch;
    const enc = new TextEncoder();
    globalThis.fetch = ((_url: string | URL | Request) => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(enc.encode("stream-bytes"));
          controller.close();
        },
      });

      return Promise.resolve(new Response(stream, { status: 200 }));
    }) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "stream-bytes");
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
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("download (stream) forwards the signal to the temporary-link fetch", async () => {
    const originalFetch = globalThis.fetch;
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;

      return Promise.resolve(new Response("hi", { status: 200 }));
    }) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "hi");
      const { signal } = new AbortController();
      await files.download("a.txt", { as: "stream", signal });
      expect(seenSignal).toBe(signal);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("download with a range routes through the temporary link and returns the slice", async () => {
    const originalFetch = globalThis.fetch;
    let seenRange: string | null | undefined;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenRange = new Headers(init?.headers).get("range");

      return Promise.resolve(
        new Response("234", {
          headers: { "content-length": "3" },
          status: 206,
        })
      );
    }) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "0123456789");
      const f = await files.download("a.txt", { range: { end: 4, start: 2 } });
      expect(seenRange).toBe("bytes=2-4");
      expect(await f.text()).toBe("234");
      expect(f.size).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("download (stream) with a range reports the slice length", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_url: string | URL | Request) =>
      Promise.resolve(
        new Response("789", { headers: { "content-length": "3" }, status: 206 })
      )) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "0123456789");

      const f = await files.download("a.txt", {
        as: "stream",
        range: { start: 7 },
      });

      expect(f.size).toBe(3);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const originalFetch = globalThis.fetch;
    const { response, state } = unrangedResponse();
    globalThis.fetch = (() =>
      Promise.resolve(response)) as unknown as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "0123456789");

      await expect(
        files.download("a.txt", { range: { end: 1, start: 0 } })
      ).rejects.toThrow(/ignored the requested byte range/u);
      expect(state.cancelled).toBe(true);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("head returns plain metadata without touching the body", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const f = await files.head("a.txt");
    expect(f.key).toBe("a.txt");
    expect(f.size).toBe(2);
    expect(f.etag).toMatch(/^rev-/u);
    // content-type is inferred from filename, not stored
    expect(f.contentType).toBe("text/plain; charset=utf-8");
    expect("text" in f).toBe(false);
    expect(filesDownloadMock).not.toHaveBeenCalled();
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("ghost.txt")).resolves.toBe(false);
  });

  test("delete is idempotent on missing keys", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.delete("ghost.txt");
  });

  test("delete removes existing item", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    await files.delete("a.txt");
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("copy duplicates the source file at the destination key", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("from.txt", "hi");
    await files.copy("from.txt", "to.txt");
    const head = await files.head("to.txt");
    expect(head.key).toBe("to.txt");
    expect(head.size).toBe(2);
  });

  test("delete of a folder's key is a no-op, never a recursive delete", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("photos/a.jpg", "a");
    await files.delete("photos");
    expect(filesDeleteV2Mock).not.toHaveBeenCalled();
    await expect(files.exists("photos/a.jpg")).resolves.toBe(true);
  });

  test("delete surfaces a non-NotFound metadata error", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(401, {
          error: { ".tag": "invalid_access_token" },
          error_summary: "invalid_access_token/",
        })
      )
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    expect(filesDeleteV2Mock).not.toHaveBeenCalled();
  });

  test.each(["", "/", "photos/"])(
    "object verbs refuse the root/folder-shaped key %p as Invalid",
    async (key) => {
      for (const rootFolderPath of [undefined, "app-root"]) {
        const files = new Files({
          adapter: dropbox({
            ...baseOpts,
            ...(rootFolderPath && { rootFolderPath }),
          }),
        });

        // oxlint-disable-next-line no-await-in-loop -- one adapter config at a time
        await expect(files.delete(key)).rejects.toMatchObject({
          code: "Invalid",
        });
        // oxlint-disable-next-line no-await-in-loop -- one adapter config at a time
        await expect(files.copy("a.txt", key)).rejects.toMatchObject({
          code: "Invalid",
        });
        // oxlint-disable-next-line no-await-in-loop -- one adapter config at a time
        await expect(files.upload(key, "x")).rejects.toMatchObject({
          code: "Invalid",
        });
        // oxlint-disable-next-line no-await-in-loop -- one adapter config at a time
        await expect(files.head(key)).rejects.toMatchObject({
          code: "Invalid",
        });
      }

      expect(filesDeleteV2Mock).not.toHaveBeenCalled();
      expect(filesCopyV2Mock).not.toHaveBeenCalled();
      expect(filesUploadMock).not.toHaveBeenCalled();
      expect(filesGetMetadataMock).not.toHaveBeenCalled();
    }
  );

  test("copy onto an existing file replaces it, like every other adapter", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("from.txt", "new");
    await files.upload("to.txt", "older");
    await files.copy("from.txt", "to.txt");
    expect(await sizeOf(files, "to.txt")).toBe(3);
    expect(filesDeleteV2Mock.mock.calls.map(([arg]) => arg.path)).toEqual([
      "/to.txt",
    ]);
    // move falls back to copy + delete, so it overwrites too.
    await files.upload("third.txt", "third!");
    await files.move("third.txt", "to.txt");
    expect(await sizeOf(files, "to.txt")).toBe(6);
    await expect(files.exists("third.txt")).resolves.toBe(false);
  });

  test("copy onto a folder stays a Conflict and deletes nothing", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("from.txt", "new");
    await files.upload("photos/a.jpg", "a");
    await expect(files.copy("from.txt", "photos")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(filesDeleteV2Mock).not.toHaveBeenCalled();
    await expect(files.exists("photos/a.jpg")).resolves.toBe(true);
  });

  test("copy onto the same file under another casing never deletes it", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "a");
    filesCopyV2Mock.mockImplementationOnce(() =>
      Promise.reject(conflictError("file"))
    );
    await expect(files.copy("a.txt", "A.txt")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(filesDeleteV2Mock).not.toHaveBeenCalled();
  });

  test("copy refuses a folder source as NotFound", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("photos/a.jpg", "a");
    await expect(files.copy("photos", "backup")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(filesCopyV2Mock).not.toHaveBeenCalled();
  });

  test("copy rethrows a non-Dropbox copy failure", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "a");
    filesCopyV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("socket hang up"), { status: 503 })
      )
    );
    await expect(
      files.copy("a.txt", "b.txt", { retries: 0 })
    ).rejects.toMatchObject({ code: "Provider" });
    expect(filesDeleteV2Mock).not.toHaveBeenCalled();
  });

  test("list returns all files (recursive) and filters folders", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "x");
    await files.upload("nested/b.txt", "x");
    const r = await files.list();
    expect(r.items.map((i) => i.key).toSorted()).toEqual([
      "a.txt",
      "nested/b.txt",
    ]);
  });

  test("list applies prefix filter", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("alpha.txt", "x");
    await files.upload("beta.txt", "x");
    const r = await files.list({ prefix: "alp" });
    expect(r.items.map((i) => i.key)).toEqual(["alpha.txt"]);
  });

  test("a delimiter lists one level and returns subfolders as prefixes", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("photos/cover.jpg", "x");
    await files.upload("photos/2023/a.jpg", "x");
    await files.upload("photos/2024/b.jpg", "x");
    const r = await files.list({ delimiter: "/", prefix: "photos/" });
    expect(r.items.map((i) => i.key)).toEqual(["photos/cover.jpg"]);
    expect(r.prefixes?.toSorted()).toEqual(["photos/2023/", "photos/2024/"]);
  });

  test("a delimiter lists the folder a partial prefix points into", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("photos.txt", "x");
    await files.upload("notes.txt", "x");
    await files.upload("photos/cover.jpg", "x");
    await files.upload("photos/2023/a.jpg", "x");
    await files.upload("photos/2024/b.jpg", "x");

    const partial = await files.list({ delimiter: "/", prefix: "photos/202" });
    expect(partial.items).toEqual([]);
    expect(partial.prefixes?.toSorted()).toEqual([
      "photos/2023/",
      "photos/2024/",
    ]);
    expect(filesListFolderMock.mock.calls.at(-1)?.[0]?.path).toBe("/photos");

    const exact = await files.list({ delimiter: "/", prefix: "photos/2024" });
    expect(exact.items).toEqual([]);
    expect(exact.prefixes).toEqual(["photos/2024/"]);

    const root = await files.list({ delimiter: "/", prefix: "photos" });
    expect(root.items.map((i) => i.key)).toEqual(["photos.txt"]);
    expect(root.prefixes).toEqual(["photos/"]);
    expect(filesListFolderMock.mock.calls.at(-1)?.[0]?.path).toBe("");
  });

  test("a delimiter on a missing folder returns an empty page", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesListFolderMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "path", path: { ".tag": "not_found" } },
          error_summary: "path/not_found/",
        })
      )
    );
    const r = await files.list({ delimiter: "/", prefix: "missing/" });
    expect(r.items).toEqual([]);
  });

  test("dropbox only supports the / delimiter", async () => {
    // `delimiter: "slash"` lets the Files wrapper refuse it up front…
    const files = new Files({ adapter: dropbox(baseOpts) });
    await expect(files.list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/only the "\/" delimiter/u),
    });
    // …and the adapter still guards a direct call.
    await expect(
      dropbox(baseOpts).list({ delimiter: "|" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(
        /^dropbox: only supports the "\/" delimiter/u
      ),
    });
  });

  test("list skips deleted entries and files without a server timestamp", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesListFolderMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult({
          cursor: "c",
          entries: [
            { ".tag": "deleted", name: "gone.txt", path_display: "/gone.txt" },
            {
              ".tag": "file",
              id: "id:x",
              name: "fresh.txt",
              path_display: "/fresh.txt",
              rev: "rev-x",
              size: 3,
            },
          ],
          has_more: false,
        })
      )
    );
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["fresh.txt"]);
    expect(r.items[0]?.lastModified).toBeUndefined();
  });

  test("list caps the page size at Dropbox's 2000-entry maximum", async () => {
    // `files/list_folder` rejects a `limit` above 2000 with a 400; `limit` is
    // a per-page cap, so a larger request is clamped rather than refused.
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.list({ limit: 5000 });
    expect(filesListFolderMock.mock.calls.at(-1)?.[0].limit).toBe(2000);
    await files.list({ limit: 50 });
    expect(filesListFolderMock.mock.calls.at(-1)?.[0].limit).toBe(50);
    await files.list();
    expect(filesListFolderMock.mock.calls.at(-1)?.[0].limit).toBeUndefined();
  });

  test("list propagates has_more cursor", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesListFolderMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult({
          cursor: "page-2-cursor",
          entries: [],
          has_more: true,
        })
      )
    );
    const r = await files.list();
    expect(r.cursor).toBe("page-2-cursor");
  });

  test("list with cursor calls filesListFolderContinue", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.list({ cursor: "saved-cursor" });
    expect(filesListFolderContinueMock).toHaveBeenCalledTimes(1);
    expect(filesListFolderContinueMock.mock.calls[0]?.[0]?.cursor).toBe(
      "saved-cursor"
    );
  });

  test("url returns a 4-hour temporary link by default", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toMatch(/^https:\/\/content\.dropboxapi\.com\/tmp\//u);
  });

  test("url returns shared link when publicByDefault is true (rewritten dl=1)", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toContain("dl=1");
    expect(url).not.toContain("dl=0");
  });

  test("url returns publicBaseUrl-joined path when set", async () => {
    const files = new Files({
      adapter: dropbox({
        ...baseOpts,
        publicBaseUrl: "https://cdn.example.com/files",
      }),
    });

    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toBe("https://cdn.example.com/files/a.txt");
  });

  test("url throws on responseContentDisposition", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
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

  for (const [mode, opts, permanent] of [
    ["the default mode", {}, /^https:\/\/content\.dropboxapi\.com\/tmp\//u],
    ["publicByDefault", { publicByDefault: true }, /dl=1/u],
    [
      "publicBaseUrl",
      { publicBaseUrl: "https://cdn.example.com" },
      /^https:\/\/cdn\.example\.com\/a\.txt$/u,
    ],
  ] as const) {
    test(`url with expiresIn mints a temporary link under ${mode}`, async () => {
      const files = new Files({ adapter: dropbox({ ...baseOpts, ...opts }) });
      await files.upload("a.txt", "hi");
      expect(await files.url("a.txt", { expiresIn: 60 })).toBe(
        `https://content.dropboxapi.com/tmp/${storedFileId("a.txt")}`
      );
      // A plain url() keeps this mode's usual link.
      expect(await files.url("a.txt")).toMatch(permanent);
    });

    test(`url caps an explicit expiresIn at 4 hours under ${mode}`, async () => {
      const files = new Files({ adapter: dropbox({ ...baseOpts, ...opts }) });
      await expect(
        files.url("a.txt", { expiresIn: 86_400 })
      ).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/14400|4h|maximum/u),
      });
    });
  }

  test("signedUrl is supported in every mode; publicUrl follows the public modes", () => {
    // Temporary links live a fixed ~4h whatever `expiresIn` says, so the
    // lifetime is provider-set; `expiresIn` above 4h still throws. The public
    // modes still mint one when asked for `expiresIn`.
    for (const [opts, publicUrl] of [
      [{}, false],
      [{ publicByDefault: true }, true],
      [{ publicBaseUrl: "https://cdn.example" }, true],
    ] as const) {
      const caps = new Files({ adapter: dropbox({ ...baseOpts, ...opts }) })
        .capabilities;

      expect(caps.signedUrl).toEqual({
        contentType: false,
        disposition: false,
        expiry: "provider",
        maxExpiresIn: 14_400,
        supported: true,
      });
      expect(caps.publicUrl).toBe(publicUrl);
    }
  });

  test("declares its capabilities", () => {
    const caps = new Files({ adapter: dropbox(baseOpts) }).capabilities;
    expect(caps.cacheControl).toBe(false);
    expect(caps.delimiter).toBe("slash");
    expect(caps.metadata).toBe(false);
    expect(caps.rangeRead).toBe(true);
    expect(caps.resumable).toBe(true);
    expect(caps.serverSideCopy).toBe(true);
    // signedUploadUrl() always throws: Dropbox's upload link is a raw-body POST.
    expect(caps.signedUpload).toEqual({
      contentType: false,
      maxSize: false,
      supported: false,
    });
    expect(caps.uploadProgress).toBe(false);
  });

  test("signedUploadUrl throws", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/signedUploadUrl is not supported/iu),
    });
  });

  test("rootFolderPath nests virtual keys under the configured folder", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, rootFolderPath: "/SDK Storage/" }),
    });

    await files.upload("a.txt", "hi");
    const [putCall] = filesUploadMock.mock.calls;
    expect(putCall?.[0]?.path).toBe("/SDK Storage/a.txt");
    // list() should still surface the un-prefixed virtual key
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
  });

  test.each([
    ["path/not_found/", "NotFound"],
    ["path_lookup/not_found/", "NotFound"],
    ["invalid_access_token/", "Unauthorized"],
    ["expired_access_token/", "Unauthorized"],
    ["missing_scope/required.scope/", "Unauthorized"],
    ["path/conflict/file/", "Conflict"],
    ["path/no_write_permission/", "Unauthorized"],
    ["other/", "Provider"],
  ] as const)(
    "mapDropboxError classifies %s as %s",
    async (summary, expected) => {
      const files = new Files({ adapter: dropbox(baseOpts) });
      filesGetMetadataMock.mockImplementationOnce(() =>
        Promise.reject(
          responseError(409, {
            error: parseSummaryToErrorBody(summary),
            error_summary: summary,
          })
        )
      );
      const err = await files.head("a.txt").catch((error: unknown) => error);
      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe(expected);
    }
  );

  test("mapDropboxError uses error_summary as message", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "path", path: { ".tag": "not_found" } },
          error_summary: "path/not_found/the-file",
        })
      )
    );
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).message).toBe("path/not_found/the-file");
  });

  test("mapDropboxError falls back to err.message when error_summary is absent", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "path", path: { ".tag": "not_found" } },
          message: "fallback message text",
        })
      )
    );
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).message).toBe("fallback message text");
  });

  test("mapDropboxError handles non-DropboxResponseError rejections with a status hint", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const err = Object.assign(new Error("boom"), { status: 404 });
    filesGetMetadataMock.mockImplementationOnce(() => Promise.reject(err));
    const result = await files.head("a.txt").catch((error: unknown) => error);
    expect(result).toBeInstanceOf(FilesError);
    expect((result as FilesError).code).toBe("NotFound");
    expect((result as FilesError).message).toBe("boom");
  });

  test("mapDropboxError falls back to the default message for a bare status", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      // oxlint-disable-next-line prefer-promise-reject-errors -- a non-Error rejection (no `message`) is the shape under test
      Promise.reject({ status: 503 })
    );
    const result = await files.head("a.txt").catch((error: unknown) => error);
    expect(result).toBeInstanceOf(FilesError);
    expect((result as FilesError).code).toBe("Provider");
    expect((result as FilesError).message).not.toBe("");
  });

  test.each([
    [401, "Unauthorized"],
    [403, "Unauthorized"],
    [412, "Conflict"],
  ] as const)(
    "mapDropboxError classifies plain status %s as %s",
    async (status, expected) => {
      const files = new Files({ adapter: dropbox(baseOpts) });
      const err = Object.assign(new Error(`http ${status}`), { status });
      filesGetMetadataMock.mockImplementationOnce(() => Promise.reject(err));
      const result = await files.head("a.txt").catch((error: unknown) => error);
      expect((result as FilesError).code).toBe(expected);
    }
  );

  test("mapDropboxError leaves a thrown FilesError unwrapped", async () => {
    // Stream-mode download throws a FilesError directly inside the try block
    // when the temporary-link fetch returns non-OK; that path runs through
    // mapDropboxError, which must pass it through untouched (same code,
    // same message, no double-wrapping).
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(new Response("nope", { status: 502 }))) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "hi");

      const err = await files
        .download("a.txt", { as: "stream" })
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toMatch(
        /temporary-link fetch failed \(502\)/u
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("upload accepts a Uint8Array body", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const bytes = new TextEncoder().encode("u8-body");
    const r = await files.upload("u8.bin", bytes);
    expect(r.size).toBe("u8-body".length);
    expect(r.contentType).toBe("application/octet-stream");
    const f = await files.download("u8.bin");
    expect(await f.text()).toBe("u8-body");
  });

  test("upload accepts an ArrayBufferView (DataView) body", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const ab = new TextEncoder().encode("dv-body").buffer as ArrayBuffer;
    const view = new DataView(ab);
    const r = await files.upload("dv.bin", view);
    expect(r.size).toBe("dv-body".length);
    expect(r.contentType).toBe("application/octet-stream");
  });

  test("download accepts ArrayBuffer-shaped fileBinary", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    const ab = new TextEncoder().encode("ab-bytes").buffer as ArrayBuffer;
    filesDownloadMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult({
          ...fileMetadata(makeFile("a.txt", Buffer.from("ab-bytes")), "a.txt"),
          fileBinary: ab,
        })
      )
    );
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("ab-bytes");
  });

  test("download accepts Blob-shaped fileBlob (browser/Workers shape)", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    const blob = new Blob(["blob-bytes"], { type: "application/x-test" });
    filesDownloadMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult({
          ...fileMetadata(
            makeFile("a.txt", Buffer.from("blob-bytes")),
            "a.txt"
          ),
          fileBlob: blob,
        })
      )
    );
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("blob-bytes");
  });

  test("download throws Provider when SDK returns neither fileBinary nor fileBlob", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "hi");
    filesDownloadMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult(fileMetadata(makeFile("a.txt", Buffer.from("hi")), "a.txt"))
      )
    );
    const err = await files.download("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Provider");
    expect((err as FilesError).message).toMatch(
      /unexpected download response shape/u
    );
  });

  test("download(stream) maps temporary-link fetch failure to Provider", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(
        new Response("server down", { status: 503 })
      )) as typeof fetch;

    try {
      const files = new Files({ adapter: dropbox(baseOpts) });
      await files.upload("a.txt", "hi");

      const err = await files
        .download("a.txt", { as: "stream" })
        .catch((error: unknown) => error);

      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toMatch(
        /temporary-link fetch failed \(503\)/u
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("download infers application/octet-stream for files without extension", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("noext", "raw-bytes");
    const f = await files.download("noext");
    expect(f.type).toBe("application/octet-stream");
  });

  test("head throws NotFound when the entry is a folder", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    // The SDK union returns FolderMetadata for folders. Cast the off-shape
    // body — the adapter runtime-checks `.tag` and rejects non-file entries.
    filesGetMetadataMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "folder", id: "folder-id", name: "subdir" })
      )) as never);
    const err = await files.head("subdir").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("NotFound");
    expect((err as FilesError).message).toMatch(/not a file.*tag=folder/u);
  });

  test("head throws NotFound when the entry is deleted", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "deleted", name: "gone.txt" })
      )) as never);
    const err = await files.head("gone.txt").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("NotFound");
    expect((err as FilesError).message).toMatch(/not a file.*tag=deleted/u);
  });

  test("exists returns false when filesGetMetadata reports a folder", async () => {
    // exists() has its own copy of the folder/deleted guard (it can't reuse
    // head() because the probe wrapper expects NotFound, not a value).
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "folder", id: "folder-id", name: "subdir" })
      )) as never);
    await expect(files.exists("subdir")).resolves.toBe(false);
  });

  test("exists returns false when filesGetMetadata reports a deleted entry", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "deleted", name: "gone.txt" })
      )) as never);
    await expect(files.exists("gone.txt")).resolves.toBe(false);
  });

  test("delete is a no-op when the file vanishes between the probe and the delete", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("x.txt", "x");
    filesDeleteV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: {
            ".tag": "path_lookup",
            path_lookup: { ".tag": "not_found" },
          },
          error_summary: "path_lookup/not_found/",
        })
      )
    );
    await expect(files.delete("x.txt")).resolves.toBeUndefined();
  });

  test("delete throws non-NotFound errors instead of swallowing them", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("x.txt", "x");
    filesDeleteV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "path_lookup", path_lookup: { ".tag": "other" } },
          error_summary: "path_lookup/other/",
        })
      )
    );
    const err = await files.delete("x.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Provider");
  });

  test("copy maps SDK errors to FilesError", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("a.txt", "a");
    filesCopyV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(401, {
          error: { ".tag": "invalid_access_token" },
          error_summary: "invalid_access_token/",
        })
      )
    );

    const err = await files
      .copy("a.txt", "b.txt")
      .catch((error: unknown) => error);

    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("upload maps SDK errors to FilesError", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesUploadMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(401, {
          error: { ".tag": "expired_access_token" },
          error_summary: "expired_access_token/",
        })
      )
    );

    const err = await files
      .upload("a.txt", "hi")
      .catch((error: unknown) => error);

    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("list maps SDK errors to FilesError", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesListFolderMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(401, {
          error: { ".tag": "missing_scope" },
          error_summary: "missing_scope/files.metadata.read",
        })
      )
    );
    const err = await files.list().catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("url maps SDK errors to FilesError", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetTemporaryLinkMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "path", path: { ".tag": "not_found" } },
          error_summary: "path/not_found/",
        })
      )
    );
    const err = await files.url("ghost.txt").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("NotFound");
  });

  test("publicByDefault leaves dl=1 URLs unchanged", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    // Two calls happen: one during upload, one during url(). Both should
    // return the dl=1 URL unchanged. The minimal `{ url }` shape is
    // sufficient for the adapter; cast around the SDK's stricter type.
    const dl1Result = (() =>
      Promise.resolve(
        wrapResult({
          ".tag": "file",
          url: "https://www.dropbox.com/scl/fi/x?dl=1",
        })
      )) as never;

    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(dl1Result);
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(dl1Result);
    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toBe("https://www.dropbox.com/scl/fi/x?dl=1");
  });

  test("publicByDefault appends dl=1 when the URL has no dl param", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    // First call (during upload) — no query string at all
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "file", url: "https://www.dropbox.com/scl/fi/x" })
      )) as never);
    // Second call (during url()) — existing query string, no dl=
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({
          ".tag": "file",
          url: "https://www.dropbox.com/scl/fi/y?token=abc",
        })
      )) as never);
    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toBe("https://www.dropbox.com/scl/fi/y?token=abc&dl=1");
  });

  test("publicByDefault recovers from shared_link_already_exists by reusing the existing URL", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    // The Dropbox SDK's `throwAsError` stores the ENTIRE parsed body at
    // err.error, so the failed variant sits under a second `error` envelope
    // (`err.error.error.shared_link_already_exists.metadata.url`) — the same
    // { error, error_summary } shape every other mock in this file uses.
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: {
            ".tag": "shared_link_already_exists",
            shared_link_already_exists: {
              metadata: {
                url: "https://www.dropbox.com/scl/fi/existing?rlkey=k&dl=0",
              },
            },
          },
          error_summary: "shared_link_already_exists/...",
        })
      )
    );
    const url = await files.url("a.txt");
    expect(url).toBe("https://www.dropbox.com/scl/fi/existing?rlkey=k&dl=1");
  });

  test("publicByDefault also tolerates an envelope-less shared_link_already_exists body", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          ".tag": "shared_link_already_exists",
          shared_link_already_exists: {
            metadata: { url: "https://www.dropbox.com/scl/fi/bare?dl=0" },
          },
        })
      )
    );
    const url = await files.url("a.txt");
    expect(url).toBe("https://www.dropbox.com/scl/fi/bare?dl=1");
  });

  test("publicByDefault rethrows shared_link_already_exists when the body isn't an object", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, [{ ".tag": "shared_link_already_exists" }])
      )
    );
    await expect(files.url("a.txt")).rejects.toBeInstanceOf(FilesError);
  });

  test("publicByDefault rewrites dl=0 to dl=1 when rlkey precedes it on /scl/fi/ links", async () => {
    // Current shared links look like `/scl/fi/<id>/<name>?rlkey=K&dl=0`; the
    // old `?dl=0` textual rewrite missed that and produced `…&dl=0&dl=1`.
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("report.pdf", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({
          ".tag": "file",
          url: "https://www.dropbox.com/scl/fi/abc123/report.pdf?rlkey=k9x&dl=0",
        })
      )) as never);
    const url = await files.url("report.pdf");
    expect(url).toBe(
      "https://www.dropbox.com/scl/fi/abc123/report.pdf?rlkey=k9x&dl=1"
    );
    expect(url).not.toContain("dl=0");
  });

  test("publicByDefault hands back an unparseable shared-link URL untouched", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("weird.txt", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({ ".tag": "file", url: "not a url" })
      )) as never);
    expect(await files.url("weird.txt")).toBe("not a url");
  });

  test("publicByDefault rethrows shared_link errors that don't carry an existing URL", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(403, {
          error: { ".tag": "access_denied" },
          error_summary: "access_denied/team_policy_disallows_public_links/",
        })
      )
    );
    const err = await files.url("a.txt").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("Unauthorized");
  });

  test("publicByDefault rethrows shared_link_already_exists when no existing URL is embedded", async () => {
    // The "already exists" recovery only fires when the embedded metadata
    // actually carries a usable url — empty/missing url falls through to
    // the outer throw rather than synthesizing a bogus link.
    const files = new Files({
      adapter: dropbox({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    sharingCreateSharedLinkWithSettingsMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          ".tag": "shared_link_already_exists",
          shared_link_already_exists: { metadata: { url: "" } },
        })
      )
    );
    const err = await files.url("a.txt").catch((error: unknown) => error);
    expect((err as FilesError).code).toBe("Conflict");
  });

  test("list filters out the root folder entry when its path equals rootFolderPath", async () => {
    const files = new Files({
      adapter: dropbox({ ...baseOpts, rootFolderPath: "rootDir" }),
    });

    filesListFolderMock.mockImplementationOnce(() =>
      Promise.resolve(
        wrapResult({
          cursor: "",
          entries: [
            {
              ".tag": "file",
              client_modified: STABLE_MODIFIED,
              id: "id:0",
              name: "rootDir",
              path_display: "/rootDir",
              path_lower: "/rootdir",
              rev: "rev-0",
              server_modified: STABLE_MODIFIED,
              size: 0,
            },
          ],
          has_more: false,
        })
      )
    );
    const r = await files.list();
    expect(r.items).toEqual([]);
  });

  test("list strips a rootFolderPath whose casing differs from the folder's", async () => {
    // The folder was created as "/Uploads"; the adapter is configured with
    // "uploads". Dropbox paths are case-insensitive, so per-key calls work,
    // but path_display reports the folder's real casing.
    const files = new Files({
      adapter: dropbox({ ...baseOpts, rootFolderPath: "uploads" }),
    });

    filesListFolderMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({
          cursor: "",
          entries: [
            listedEntry("/Uploads", "folder"),
            listedEntry("/Uploads/a.txt"),
            listedEntry("/Uploads/Docs/b.txt"),
            // A sibling whose name merely starts with the root isn't under
            // it, and neither is an unrelated path.
            listedEntry("/UploadsX/c.txt"),
            listedEntry("/elsewhere/d.txt"),
          ],
          has_more: false,
        })
      )) as never);
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual([
      "a.txt",
      "Docs/b.txt",
      "UploadsX/c.txt",
      "elsewhere/d.txt",
    ]);

    filesListFolderMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({
          cursor: "",
          entries: [
            listedEntry("/Uploads/Docs", "folder"),
            listedEntry("/Uploads/a.txt"),
          ],
          has_more: false,
        })
      )) as never);
    const folded = await files.list({ delimiter: "/" });
    expect(folded.items.map((i) => i.key)).toEqual(["a.txt"]);
    expect(folded.prefixes).toEqual(["Docs/"]);

    // A listed key round-trips: head() addresses it under the configured root.
    filesGetMetadataMock.mockClear();
    await files.head("a.txt").catch(() => null);
    expect(filesGetMetadataMock.mock.calls[0]?.[0]).toMatchObject({
      path: "/uploads/a.txt",
    });
  });

  test("list skips folder entries", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesListFolderMock.mockImplementationOnce((() =>
      Promise.resolve(
        wrapResult({
          cursor: "",
          entries: [
            { ".tag": "folder", id: "fid", name: "sub", path_display: "/sub" },
            {
              ".tag": "file",
              client_modified: STABLE_MODIFIED,
              id: "id:1",
              name: "a.txt",
              path_display: "/a.txt",
              path_lower: "/a.txt",
              rev: "rev-1",
              server_modified: STABLE_MODIFIED,
              size: 2,
            },
          ],
          has_more: false,
        })
      )) as never);
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
  });

  test("mapDropboxError tolerates deeply nested error bodies (depth guard)", async () => {
    // Build a body nested ~8 levels deep — past the recursion guard. The
    // classifier should still complete without blowing the stack and
    // gracefully fall back to Provider since no recognized tag is reachable
    // before the depth limit kicks in.
    interface DeepNode {
      nested?: DeepNode;
      ".tag"?: string;
    }

    const body: DeepNode = {};
    let cur = body;

    for (let i = 0; i < 8; i += 1) {
      cur.nested = { ".tag": `level-${i}` };
      cur = cur.nested;
    }

    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      Promise.reject(responseError(500, body))
    );
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Provider");
  });

  test("mapDropboxError tolerates non-object error bodies", async () => {
    // Defensive: the DropboxResponseError contract takes any value as the
    // body. errorSummary should bail out cleanly on null without throwing.
    const files = new Files({ adapter: dropbox(baseOpts) });
    filesGetMetadataMock.mockImplementationOnce(() =>
      Promise.reject(responseError(500, null))
    );
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Provider");
    expect((err as FilesError).message).toBe("Dropbox error");
  });

  test("upload uses the sequential session loop for files larger than 150MB at concurrency 1", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    // 150 MiB + 1 byte — just over the simple-upload threshold.
    const SIZE = 150 * 1024 * 1024 + 1;
    const big = Buffer.allocUnsafe(SIZE);

    const r = await files.upload("big.bin", big, {
      multipart: { concurrency: 1 },
    });

    expect(r.size).toBe(SIZE);
    expect(filesUploadMock).not.toHaveBeenCalled();
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionFinishMock).toHaveBeenCalledTimes(1);
    // Chunk size is 8 MiB. After the start (chunk 0) we append until the
    // remaining tail is <= 8 MiB. For 150MiB+1: append at offsets 8..136
    // inclusive (17 calls), then finish handles the 6MiB+1 tail at offset 144.
    expect(filesUploadSessionAppendV2Mock).toHaveBeenCalledTimes(17);
    const finishArg = filesUploadSessionFinishMock.mock.calls[0]?.[0];
    expect(finishArg?.cursor.session_id).toBe("session-1");
    expect(finishArg?.cursor.offset).toBe(144 * 1024 * 1024);
    expect(finishArg?.commit.path).toBe("/big.bin");

    // The append cursor offsets must monotonically advance by 8 MiB.
    const offsets = filesUploadSessionAppendV2Mock.mock.calls.map(
      (c) => (c[0] as { cursor: { offset: number } }).cursor.offset
    );

    expect(offsets[0]).toBe(8 * 1024 * 1024);
    expect(offsets.at(-1)).toBe(136 * 1024 * 1024);

    for (let i = 1; i < offsets.length; i += 1) {
      expect((offsets[i] ?? 0) - (offsets[i - 1] ?? 0)).toBe(8 * 1024 * 1024);
    }
  });

  test("streams a large body through the session chunk-by-chunk (no full buffer)", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });
    const MB = 1024 * 1024;

    // Five 2 MiB reads = 10 MiB, coalesced into 4 MiB session chunks.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < 5; i += 1) {
          controller.enqueue(new Uint8Array(2 * MB));
        }

        controller.close();
      },
    });

    const r = await files.upload("streamed-big.bin", stream, {
      multipart: { partSize: 4 * MB },
    });

    expect(r.size).toBe(10 * MB);
    // Never falls back to the buffered simple upload.
    expect(filesUploadMock).not.toHaveBeenCalled();
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    // start(0–4) → append(4–8) → finish(8–10) handles the 2 MiB tail.
    expect(filesUploadSessionAppendV2Mock).toHaveBeenCalledTimes(1);
    const appendArg = filesUploadSessionAppendV2Mock.mock.calls[0]?.[0];
    expect(appendArg?.cursor.offset).toBe(4 * MB);
    expect(appendArg?.contents.byteLength).toBe(4 * MB);
    const finishArg = filesUploadSessionFinishMock.mock.calls[0]?.[0];
    expect(finishArg?.cursor.offset).toBe(8 * MB);
    expect(finishArg?.contents.byteLength).toBe(2 * MB);
  });

  test("caps an oversized partSize at Dropbox's per-request limit", async () => {
    // Dropbox rejects any upload_session request over 150 MB, and non-final
    // chunks must be 4 MiB multiples, so partSize is clamped to 148 MiB. A
    // 160 MiB body with a 1 GiB partSize must therefore go start(0-148) →
    // finish(148-160) rather than one 160 MiB append.
    const files = new Files({ adapter: dropbox(baseOpts) });
    const MB = 1024 * 1024;
    const big = Buffer.allocUnsafe(160 * MB);

    const r = await files.upload("capped.bin", big, {
      multipart: { concurrency: 1, partSize: 1024 * MB },
    });

    expect(r.size).toBe(160 * MB);
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    const startArg = filesUploadSessionStartMock.mock.calls[0]?.[0];
    expect(startArg?.contents.byteLength).toBe(148 * MB);
    expect(filesUploadSessionAppendV2Mock).not.toHaveBeenCalled();
    const finishArg = filesUploadSessionFinishMock.mock.calls[0]?.[0];
    expect(finishArg?.cursor.offset).toBe(148 * MB);
    expect(finishArg?.contents.byteLength).toBe(12 * MB);
  });

  test("upload runs a concurrent session for files larger than 150MB by default", async () => {
    const adapter = dropbox(baseOpts);
    const MB = 1024 * 1024;
    // 150 MiB + 1 byte in 8 MiB chunks: 18 full chunks plus a 6 MiB + 1 tail.
    const SIZE = 150 * MB + 1;
    const { signal } = new AbortController();

    const r = await adapter.upload("big.bin", Buffer.allocUnsafe(SIZE), {
      signal,
    });

    expect(r.size).toBe(SIZE);
    expect(filesUploadMock).not.toHaveBeenCalled();

    const startArg = filesUploadSessionStartMock.mock.calls[0]?.[0] as {
      contents: Uint8Array;
      session_type?: { ".tag": string };
    };

    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    expect(startArg.session_type).toEqual({ ".tag": "concurrent" });
    expect(startArg.contents.byteLength).toBe(0);

    // Every chunk is an append; only the tail closes the session.
    const appends = filesUploadSessionAppendV2Mock.mock.calls.map(
      ([arg]) => arg
    );

    expect(appends).toHaveLength(19);
    expect(
      appends.map((arg) => arg.cursor.offset).toSorted((a, b) => a - b)
    ).toEqual(Array.from({ length: 19 }, (_, index) => index * 8 * MB));
    expect(appends.filter((arg) => arg.close)).toEqual([
      expect.objectContaining({
        cursor: expect.objectContaining({ offset: 144 * MB }),
      }),
    ]);

    for (const options of requestOptions(filesUploadSessionAppendV2Mock)) {
      expect((options as { signal?: unknown }).signal).toBeInstanceOf(
        AbortSignal
      );
    }

    // Finish commits the closed session with no further bytes.
    const finishArg = filesUploadSessionFinishMock.mock.calls[0]?.[0];
    expect(filesUploadSessionFinishMock).toHaveBeenCalledTimes(1);
    expect(finishArg?.cursor.offset).toBe(SIZE);
    expect(finishArg?.contents.byteLength).toBe(0);
    expect(finishArg?.commit).toEqual({
      mode: { ".tag": "overwrite" },
      mute: true,
      path: "/big.bin",
    });
  });

  test("an empty stream uploads as a single empty file", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.close();
      },
    });

    const r = await files.upload("empty.txt", stream);
    expect(r.size).toBe(0);
    expect(filesUploadMock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionStartMock).not.toHaveBeenCalled();
  });

  test("a small stream uses a single simple upload, not a session", async () => {
    const files = new Files({ adapter: dropbox(baseOpts) });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("tiny stream body"));
        controller.close();
      },
    });

    const r = await files.upload("small-stream.txt", stream);

    expect(r.size).toBe("tiny stream body".length);
    expect(filesUploadMock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionStartMock).not.toHaveBeenCalled();
  });

  test("stream chunker splits a single oversized read into multiple session chunks", async () => {
    // The stream emits one 12 MiB read, larger than the 4 MiB part size. The
    // chunker must slice the remainder off the head of that read repeatedly
    // (the `head.byteLength > need` branch) rather than only coalescing across
    // separate reads, so the session sees clean 4 MiB pieces.
    const files = new Files({ adapter: dropbox(baseOpts) });
    const MB = 1024 * 1024;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(12 * MB));
        controller.close();
      },
    });

    const r = await files.upload("oversized-read.bin", stream, {
      multipart: { partSize: 4 * MB },
    });

    expect(r.size).toBe(12 * MB);
    expect(filesUploadMock).not.toHaveBeenCalled();
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    // start(0–4) → append(4–8) → finish(8–12): one append, one finish.
    expect(filesUploadSessionAppendV2Mock).toHaveBeenCalledTimes(1);
    const appendArg = filesUploadSessionAppendV2Mock.mock.calls[0]?.[0];
    expect(appendArg?.cursor.offset).toBe(4 * MB);
    expect(appendArg?.contents.byteLength).toBe(4 * MB);
    const finishArg = filesUploadSessionFinishMock.mock.calls[0]?.[0];
    expect(finishArg?.cursor.offset).toBe(8 * MB);
    expect(finishArg?.contents.byteLength).toBe(4 * MB);
  });

  test("buffers a non-ReadableStream stream-like body via collectStream", async () => {
    // `upload()` routes only true `ReadableStream` instances through the
    // chunked session path. A stream-like body that exposes `getReader()` but
    // isn't an instanceof ReadableStream falls through normalizeBody's type
    // checks to collectStream, which drains it into a single buffer.
    const adapter = dropbox(baseOpts);
    const enc = new TextEncoder();

    const reads = [
      enc.encode("collect-"),
      enc.encode("via-"),
      enc.encode("reader"),
    ];

    let i = 0;

    const streamLike = {
      getReader() {
        return {
          read() {
            if (i < reads.length) {
              const value = reads[i];
              i += 1;

              return Promise.resolve({ done: false, value });
            }

            return Promise.resolve({ done: true, value: undefined });
          },
        };
      },
    };

    const r = await adapter.upload("collected.bin", streamLike as never);
    expect(r.size).toBe("collect-via-reader".length);
    expect(r.contentType).toBe("application/octet-stream");
    const f = await adapter.download("collected.bin");
    expect(await f.text()).toBe("collect-via-reader");
  });
});

const resumableAdapter = () => dropbox(baseOpts);

describe("dropbox resumable uploads", () => {
  const FOUR_MIB = 4 * 1024 * 1024;

  test("fresh multi-chunk upload starts, appends, and finishes", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    const control = new UploadControl();

    const result = await files.upload(
      "doc.bin",
      new Uint8Array(FOUR_MIB + 10),
      { control, multipart: { partSize: FOUR_MIB } }
    );

    expect(result.size).toBe(FOUR_MIB + 10);
    expect(control.status).toBe("completed");
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionAppendV2Mock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionFinishMock).toHaveBeenCalledTimes(1);
    expect(control.session?.provider).toBe("dropbox");
  });

  test("a single-chunk body goes straight to finish", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    await files.upload("small.bin", "hello", {
      control: new UploadControl(),
    });
    expect(filesUploadSessionStartMock).toHaveBeenCalledTimes(1);
    expect(filesUploadSessionAppendV2Mock).not.toHaveBeenCalled();
    expect(filesUploadSessionFinishMock).toHaveBeenCalledTimes(1);
  });

  test("resume continues from the token's offset", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      offset: FOUR_MIB,
      path: "/doc.bin",
      provider: "dropbox",
      sessionId: "session-1",
    };

    const result = await files.upload(
      "doc.bin",
      new Uint8Array(FOUR_MIB + 10),
      { control: UploadControl.from(token), multipart: { partSize: FOUR_MIB } }
    );

    expect(result.size).toBe(FOUR_MIB + 10);
    expect(filesUploadSessionStartMock).not.toHaveBeenCalled();
    expect(filesUploadSessionAppendV2Mock).not.toHaveBeenCalled();
    expect(filesUploadSessionFinishMock).toHaveBeenCalledTimes(1);
  });

  test("abort stops appending (discard is a no-op)", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab.bin", new Uint8Array(FOUR_MIB + 10), {
      control,
      multipart: { partSize: FOUR_MIB },
      onProgress: ({ loaded }) => {
        if (loaded >= FOUR_MIB && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(control.status).toBe("aborted");
    expect(filesUploadSessionFinishMock).not.toHaveBeenCalled();
  });

  test("metadata is rejected", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("m.bin", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
  });

  test("cacheControl is rejected", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("c.bin", "data", {
        cacheControl: "public",
        control: new UploadControl(),
      })
    ).rejects.toThrow(/cacheControl/u);
  });

  test("a sessionStart failure is wrapped", async () => {
    filesUploadSessionStartMock.mockImplementationOnce(() =>
      Promise.reject(new Error("start boom"))
    );
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("x.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a sessionAppend failure is wrapped", async () => {
    filesUploadSessionAppendV2Mock.mockImplementationOnce(() =>
      Promise.reject(new Error("append boom"))
    );
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("x.bin", new Uint8Array(FOUR_MIB + 10), {
        control: new UploadControl(),
        multipart: { partSize: FOUR_MIB },
        retries: 0,
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a retried append Dropbox already applied moves on from its correct_offset", async () => {
    // The first append lands but its reply is lost, so the retry re-sends the
    // same bytes and Dropbox answers with where the session really is.
    const driver = resumableAdapter().resumableUpload?.("doc.bin", {
      multipart: { partSize: FOUR_MIB },
    }) as OffsetResumableDriver;

    const total = FOUR_MIB + 10;

    const session = await driver.begin({
      contentType: "application/octet-stream",
      total,
    });

    filesUploadSessionAppendV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "incorrect_offset", correct_offset: FOUR_MIB },
          error_summary: "incorrect_offset/..",
        })
      )
    );
    await expect(
      driver.uploadAt({
        data: new Uint8Array(FOUR_MIB),
        isLast: false,
        offset: 0,
        total,
      })
    ).resolves.toEqual({ nextOffset: FOUR_MIB });
    // The resume token follows, so a later resume doesn't replay the chunk.
    expect(session).toMatchObject({ offset: FOUR_MIB });
    await driver.uploadAt({
      data: new Uint8Array(10),
      isLast: true,
      offset: FOUR_MIB,
      total,
    });
    expect(filesUploadSessionFinishMock.mock.calls.at(-1)?.[0].cursor).toEqual({
      offset: FOUR_MIB,
      session_id: session.provider === "dropbox" ? session.sessionId : "",
    });
    await expect(driver.complete([])).resolves.toMatchObject({ size: total });
  });

  test("a stale resume token's finish moves on from the nested correct_offset", async () => {
    const driver = resumableAdapter().resumableUpload?.("doc.bin", {
      multipart: { partSize: FOUR_MIB },
    }) as OffsetResumableDriver;

    driver.adopt({
      contentType: "application/octet-stream",
      offset: 0,
      path: "/doc.bin",
      provider: "dropbox",
      sessionId: "session-1",
    });
    filesUploadSessionFinishMock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: {
            ".tag": "lookup_failed",
            lookup_failed: { ".tag": "incorrect_offset", correct_offset: 6 },
          },
          error_summary: "lookup_failed/incorrect_offset/..",
        })
      )
    );
    await expect(
      driver.uploadAt({
        data: new Uint8Array(10),
        isLast: true,
        offset: 0,
        total: 10,
      })
    ).resolves.toEqual({ nextOffset: 6 });
  });

  test("an incorrect_offset that isn't ahead of the chunk still fails", async () => {
    const driver = resumableAdapter().resumableUpload?.("doc.bin", {
      multipart: { partSize: FOUR_MIB },
    }) as OffsetResumableDriver;

    await driver.begin({ contentType: "application/octet-stream", total: 20 });
    filesUploadSessionAppendV2Mock.mockImplementationOnce(() =>
      Promise.reject(
        responseError(409, {
          error: { ".tag": "incorrect_offset", correct_offset: 0 },
          error_summary: "incorrect_offset/..",
        })
      )
    );
    await expect(
      driver.uploadAt({
        data: new Uint8Array(10),
        isLast: false,
        offset: 10,
        total: 20,
      })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("driving the session out of order is Invalid, not a retryable Provider", async () => {
    const driver = resumableAdapter().resumableUpload?.(
      "doc.bin",
      {}
    ) as OffsetResumableDriver;

    await expect(
      Promise.resolve().then(() => driver.probe())
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/not started/u),
    });
    await expect(
      Promise.resolve().then(() => driver.complete([]))
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/did not finalize/u),
    });
  });

  test("resuming a non-dropbox token throws", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const token = {
      bucket: "b",
      key: "doc.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("doc.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });

  test("resuming a mismatched path throws", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      offset: 0,
      path: "/other.bin",
      provider: "dropbox",
      sessionId: "session-1",
    };

    await expect(
      files.upload("doc.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });
});

describe("dropbox request options", () => {
  const FOUR_MIB = 4 * 1024 * 1024;

  test("every SDK route gets the caller's abort signal", async () => {
    const adapter = dropbox(baseOpts);
    const { signal } = new AbortController();
    await adapter.upload("a.txt", "hello", { signal });
    // A stream over one chunk runs a whole session: start, append, finish.
    await adapter.upload(
      "s.bin",
      new Blob([new Uint8Array(2 * FOUR_MIB + 10)]).stream(),
      { multipart: { partSize: FOUR_MIB }, signal }
    );
    await adapter.download("a.txt", { signal });
    await adapter.head("a.txt", { signal });
    await adapter.exists("a.txt", { signal });
    await adapter.copy("a.txt", "b.txt", { signal });
    await adapter.list({ signal });
    await adapter.list({ cursor: "next", signal });
    await adapter.url("a.txt", { signal });
    await adapter.delete("b.txt", { signal });

    for (const route of [
      filesUploadMock,
      filesUploadSessionStartMock,
      filesUploadSessionAppendV2Mock,
      filesUploadSessionFinishMock,
      filesDownloadMock,
      filesGetMetadataMock,
      filesCopyV2Mock,
      filesListFolderMock,
      filesListFolderContinueMock,
      filesGetTemporaryLinkMock,
      filesDeleteV2Mock,
    ]) {
      expect(requestOptions(route).length).toBeGreaterThan(0);

      for (const options of requestOptions(route)) {
        expect(options).toEqual({ signal });
      }
    }
  });

  test("the shared link and resumable chunks carry the signal too", async () => {
    const { signal } = new AbortController();
    await dropbox({ ...baseOpts, publicByDefault: true }).upload(
      "p.txt",
      "hi",
      { signal }
    );
    expect(requestOptions(sharingCreateSharedLinkWithSettingsMock)).toEqual([
      { signal },
    ]);
    const files = new Files({ adapter: dropbox(baseOpts) });
    await files.upload("r.bin", new Uint8Array(FOUR_MIB + 10), {
      control: new UploadControl(),
      multipart: { partSize: FOUR_MIB },
    });

    const chunkOptions = [
      ...requestOptions(filesUploadSessionAppendV2Mock),
      ...requestOptions(filesUploadSessionFinishMock),
    ];

    expect(chunkOptions).toHaveLength(2);

    for (const options of chunkOptions) {
      expect((options as { signal?: unknown }).signal).toBeInstanceOf(
        AbortSignal
      );
    }
  });

  test("routes get no transport options without a signal", async () => {
    await dropbox(baseOpts).upload("a.txt", "hello");
    expect(requestOptions(filesUploadMock)).toEqual([undefined]);
  });
});
