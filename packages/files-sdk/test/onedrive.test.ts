import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

import { GraphError } from "@microsoft/microsoft-graph-client";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { mapGraphError, onedrive } from "../src/onedrive/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";

// Read helpers (an `await` result is never dereferenced inline).
const sizeOf = async (
  files: { head: (key: string) => Promise<{ size: number }> },
  key: string
): Promise<number> => {
  const info = await files.head(key);

  return info.size;
};

interface FakeItem {
  id: string;
  name: string;
  size: number;
  eTag?: string;
  lastModifiedDateTime?: string;
  webUrl?: string;
  mimeType?: string;
  isFolder?: boolean;
  bytes?: Buffer;
}

const STABLE_MODIFIED = "2024-01-02T03:04:05.000Z";
const STABLE_MODIFIED_MS = new Date(STABLE_MODIFIED).getTime();

// keyed by virtual path under root
let store: Map<string, FakeItem>;
let nextId = 0;

const newId = (): string => {
  nextId += 1;

  return `id-${nextId}`;
};

const parseItemPath = (
  apiPath: string
): { virtualPath: string; suffix?: string } | null => {
  const [pathOnly] = apiPath.split("?", 1);

  // Strip whichever base prefix the adapter generated:
  //   /me/drive | /drives/{id} | /sites/{id}/drive | /users/{id}/drive
  // and parse the remaining /root[:/path:][/suffix] tail. Examples:
  //   .../root:/docs/a.txt:               -> { virtualPath: "docs/a.txt" }
  //   .../root:/docs/a.txt:/content       -> { virtualPath: "docs/a.txt", suffix: "content" }
  //   .../root:/docs:/children            -> { virtualPath: "docs",       suffix: "children" }
  //   .../root/children                   -> { virtualPath: "",           suffix: "children" }
  const tail = (pathOnly ?? apiPath).replace(
    /^(?:\/me\/drive|\/drives\/[^/]+|\/sites\/[^/]+\/drive|\/users\/[^/]+\/drive)/u,
    ""
  );

  if (tail === "/root") {
    return { virtualPath: "" };
  }

  if (tail === "/root/children") {
    return { suffix: "children", virtualPath: "" };
  }

  const m = /^\/root:\/(?<path>[^:]*):(?:\/(?<rest>.+))?$/u.exec(tail);

  if (!m) {
    return null;
  }

  const [, encoded = "", suffix] = m;

  const virtualPath = encoded
    .split("/")
    .filter(Boolean)
    .map(decodeURIComponent)
    .join("/");

  return suffix === undefined ? { virtualPath } : { suffix, virtualPath };
};

const makeItem = (
  virtualPath: string,
  bytes: Buffer,
  contentType: string
): FakeItem => {
  const id = newId();
  const idx = virtualPath.lastIndexOf("/");
  const name = idx === -1 ? virtualPath : virtualPath.slice(idx + 1);

  return {
    bytes,
    eTag: `"etag-${id}"`,
    id,
    lastModifiedDateTime: STABLE_MODIFIED,
    mimeType: contentType,
    name,
    size: bytes.byteLength,
    webUrl: `https://contoso-my.sharepoint.com/personal/u/Documents/${virtualPath}`,
  };
};

const itemToDriveItem = (it: FakeItem) => ({
  "@microsoft.graph.downloadUrl": `https://download.example.com/${it.id}`,
  eTag: it.eTag,
  ...(it.isFolder
    ? { folder: { childCount: 0 } }
    : { file: { mimeType: it.mimeType } }),
  id: it.id,
  lastModifiedDateTime: it.lastModifiedDateTime,
  name: it.name,
  size: it.size,
  webUrl: it.webUrl,
});

const defaultGet = (
  apiPath: string,
  responseType?: string
): Promise<unknown> => {
  const parsed = parseItemPath(apiPath);

  if (!parsed) {
    return Promise.reject(new GraphError(404, "Unknown path"));
  }

  if (parsed.suffix === "children") {
    const folder = parsed.virtualPath;
    const children: FakeItem[] = [];

    for (const [vp, item] of store) {
      if (folder === "") {
        if (!vp.includes("/")) {
          children.push(item);
        }
      } else if (
        vp.startsWith(`${folder}/`) &&
        !vp.slice(folder.length + 1).includes("/")
      ) {
        children.push(item);
      }
    }

    return Promise.resolve({ value: children.map(itemToDriveItem) });
  }

  if (parsed.suffix === "content") {
    const it = store.get(parsed.virtualPath);

    if (!it) {
      return Promise.reject(new GraphError(404, "Not found"));
    }

    if (responseType === "stream") {
      // The real client resolves `ResponseType.STREAM` with the fetch
      // Response body — a web ReadableStream, never a Node Readable.
      return Promise.resolve(
        new Blob([new Uint8Array(it.bytes ?? Buffer.alloc(0))]).stream()
      );
    }

    const buf = it.bytes ?? Buffer.alloc(0);

    return Promise.resolve(
      buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength)
    );
  }

  if (parsed.suffix === undefined) {
    const it = store.get(parsed.virtualPath);

    if (!it) {
      return Promise.reject(new GraphError(404, "Not found"));
    }

    return Promise.resolve(itemToDriveItem(it));
  }

  return Promise.reject(
    new GraphError(404, `Unsupported GET suffix: ${parsed.suffix}`)
  );
};

// Create a folder (`conflictBehavior: "fail"`): 409 when the name is taken,
// 404 when the parent folder is missing.
const createFakeFolder = (
  parent: string,
  body: { name: string }
): Promise<unknown> => {
  if (parent && !store.get(parent)?.isFolder) {
    return Promise.reject(new GraphError(404, "Parent folder not found"));
  }

  const path = parent ? `${parent}/${body.name}` : body.name;

  if (store.has(path)) {
    return Promise.reject(new GraphError(409, "nameAlreadyExists"));
  }

  const folder: FakeItem = {
    ...makeItem(path, Buffer.alloc(0), "application/octet-stream"),
    isFolder: true,
  };

  store.set(path, folder);

  return Promise.resolve(itemToDriveItem(folder));
};

// Graph's copy, unlike a path-addressed upload, doesn't create the
// destination folder: `parentReference.path` must already exist.
const missingCopyParent = (responseType?: string): Promise<unknown> =>
  responseType === "raw"
    ? Promise.resolve(
        Response.json(
          {
            error: {
              code: "itemNotFound",
              message: "The parent folder does not exist",
            },
          },
          { status: 404 }
        )
      )
    : Promise.reject(new GraphError(404, "Parent folder not found"));

const defaultPost = (
  apiPath: string,
  body: unknown,
  responseType?: string
): Promise<unknown> => {
  const parsed = parseItemPath(apiPath);

  if (!parsed) {
    return Promise.reject(new GraphError(404, "Unknown path"));
  }

  if (parsed.suffix === "createUploadSession") {
    return Promise.resolve({
      uploadUrl: `https://sn3302.up.1drv.com/up/session/${encodeURIComponent(parsed.virtualPath)}`,
    });
  }

  if (parsed.suffix === "children") {
    return createFakeFolder(parsed.virtualPath, body as { name: string });
  }

  if (parsed.suffix === "createLink") {
    const it = store.get(parsed.virtualPath);

    if (!it) {
      return Promise.reject(new GraphError(404, "Not found"));
    }

    return Promise.resolve({
      link: {
        scope: "anonymous",
        type: "view",
        webUrl: `https://share.example.com/${it.id}`,
      },
    });
  }

  if (parsed.suffix === "copy") {
    const src = store.get(parsed.virtualPath);

    if (!src) {
      return Promise.reject(new GraphError(404, "Not found"));
    }

    const b = body as {
      name: string;
      parentReference: { path: string };
    };

    const parentPath = b.parentReference.path;

    const parentVirtual = parentPath
      .replace(/^\/drive\/root:?\/?/u, "")
      .split("/")
      .filter(Boolean)
      .map(decodeURIComponent)
      .join("/");

    const dest = parentVirtual ? `${parentVirtual}/${b.name}` : b.name;

    if (parentVirtual && !store.get(parentVirtual)?.isFolder) {
      return missingCopyParent(responseType);
    }

    const newItem = makeItem(
      dest,
      src.bytes ?? Buffer.alloc(0),
      src.mimeType ?? "application/octet-stream"
    );

    store.set(dest, newItem);

    if (responseType === "raw") {
      return Promise.resolve(
        new Response(null, {
          headers: {
            Location: `https://copy-monitor.example.com/${newItem.id}`,
          },
          status: 202,
        })
      );
    }

    return Promise.resolve(itemToDriveItem(newItem));
  }

  return Promise.reject(
    new GraphError(404, `Unsupported POST suffix: ${parsed.suffix}`)
  );
};

const bodyToBuffer = (body: unknown): Buffer => {
  if (Buffer.isBuffer(body)) {
    return body;
  }

  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }

  return Buffer.from(String(body));
};

const defaultPut = (
  apiPath: string,
  body: unknown,
  headers: Record<string, string>
): Promise<unknown> => {
  const parsed = parseItemPath(apiPath);

  if (!parsed || parsed.suffix !== "content") {
    return Promise.reject(
      new GraphError(400, `Unsupported PUT path: ${apiPath}`)
    );
  }

  const buf = bodyToBuffer(body);
  const ct = headers["Content-Type"] ?? "application/octet-stream";
  const item = makeItem(parsed.virtualPath, buf, ct);
  store.set(parsed.virtualPath, item);

  return Promise.resolve(itemToDriveItem(item));
};

const defaultDelete = (apiPath: string): Promise<void> => {
  // `/items/{id}` addressing (delete by the id of an inspected item).
  const byId = /\/items\/(?<id>[^/]+)$/u.exec(apiPath)?.groups?.id;

  if (byId !== undefined) {
    const id = decodeURIComponent(byId);

    for (const [vp, item] of store) {
      if (item.id === id) {
        store.delete(vp);

        return Promise.resolve();
      }
    }

    return Promise.reject(new GraphError(404, "Not found"));
  }

  const parsed = parseItemPath(apiPath);

  if (!parsed || parsed.suffix !== undefined) {
    return Promise.reject(
      new GraphError(400, `Unsupported DELETE path: ${apiPath}`)
    );
  }

  if (!store.has(parsed.virtualPath)) {
    return Promise.reject(new GraphError(404, "Not found"));
  }

  store.delete(parsed.virtualPath);

  return Promise.resolve();
};

// Per-method dispatch mocks. Tests can override via .mockImpl() for negative
// paths.
const dispatchGet = mock((path: string, responseType?: string) =>
  defaultGet(path, responseType)
);

const dispatchPost = mock(
  (path: string, body: unknown, responseType?: string) =>
    defaultPost(path, body, responseType)
);

const dispatchPut = mock(
  (path: string, body: unknown, headers: Record<string, string>) =>
    defaultPut(path, body, headers)
);

const dispatchDelete = mock((path: string) => defaultDelete(path));

// Every `.query(...)` a request builder received, by API path.
let queryCalls: { path: string; query: unknown }[] = [];

// Every `.top(...)` (Graph `$top` page size) a request builder received.
let topCalls: { path: string; top: unknown }[] = [];

const makeRequestBuilder = (path: string) => {
  let responseType: string | undefined;
  const headers: Record<string, string> = {};

  const builder = {
    _path: path,
    delete() {
      return dispatchDelete(path);
    },
    filter() {
      return builder;
    },
    get() {
      return dispatchGet(path, responseType);
    },
    getStream() {
      return dispatchGet(path, "stream");
    },
    header(k: unknown, v: unknown) {
      headers[k as string] = v as string;

      return builder;
    },
    patch() {
      throw new Error("PATCH not implemented in test fake");
    },
    post(body: unknown) {
      return dispatchPost(path, body, responseType);
    },
    put(body: unknown) {
      return dispatchPut(path, body, headers);
    },
    query(q: unknown) {
      queryCalls.push({ path, query: q });

      return builder;
    },
    responseType(t: unknown) {
      responseType = t as string;

      return builder;
    },
    select() {
      return builder;
    },
    skip() {
      return builder;
    },
    top(n: unknown) {
      topCalls.push({ path, top: n });

      return builder;
    },
  };

  return builder;
};

const fakeClient = {
  api(path: string) {
    return makeRequestBuilder(path);
  },
};

const baseOpts = { client: fakeClient as never };

// Answer the copy monitor's poll with `completed` for the body of `fn`.
const withCompletedCopyMonitor = async (fn: () => Promise<void>) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      Response.json({ status: "completed" })
    )) as unknown as typeof fetch;

  try {
    await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
};

beforeEach(() => {
  store = new Map();
  nextId = 0;
  dispatchGet.mockClear();
  dispatchPost.mockClear();
  dispatchPut.mockClear();
  dispatchDelete.mockClear();
  queryCalls = [];
  topCalls = [];
});

afterEach(() => {
  // No-op — global fetch is restored per-test where needed.
});

describe("onedrive adapter", () => {
  test("missing auth throws at construction", () => {
    expect(() => onedrive({})).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/missing auth/iu),
      })
    );
  });

  test("multiple auth shapes throws at construction", () => {
    expect(() =>
      onedrive({
        accessToken: "x",
        client: fakeClient as never,
      })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/exactly one/iu),
      })
    );
  });

  test("clientCredentials without driveId/siteId/userId throws", () => {
    expect(() =>
      onedrive({
        clientCredentials: {
          clientId: "c",
          clientSecret: "s",
          tenantId: "t",
        },
      })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(
          /driveId.*siteId.*userId|interactive user/iu
        ),
      })
    );
  });

  test("multiple drive targets throws", () => {
    expect(() =>
      onedrive({
        accessToken: "x",
        driveId: "d1",
        siteId: "s1",
      })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/at most one/iu),
      })
    );
  });

  test("an explicit target ignores env targets instead of counting them", async () => {
    process.env.ONEDRIVE_SITE_ID = "env-site";
    process.env.ONEDRIVE_USER_ID = "env-user";

    try {
      const files = new Files({
        adapter: onedrive({ ...baseOpts, driveId: "drv-explicit" }),
      });

      await files.upload("a.txt", "hi");
      expect(dispatchPut.mock.calls[0]?.[0]).toBe(
        "/drives/drv-explicit/root:/a.txt:/content"
      );
    } finally {
      delete process.env.ONEDRIVE_SITE_ID;
      delete process.env.ONEDRIVE_USER_ID;
    }
  });

  test("env targets are used when no option names one, and must be unique", async () => {
    process.env.ONEDRIVE_SITE_ID = "env-site";

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("a.txt", "hi");
      expect(dispatchPut.mock.calls[0]?.[0]).toBe(
        "/sites/env-site/drive/root:/a.txt:/content"
      );
      process.env.ONEDRIVE_DRIVE_ID = "env-drive";
      expect(() => onedrive(baseOpts)).toThrow(
        expect.objectContaining({
          code: "Invalid",
          message: expect.stringMatching(/at most one/iu),
        })
      );
    } finally {
      delete process.env.ONEDRIVE_SITE_ID;
      delete process.env.ONEDRIVE_DRIVE_ID;
    }
  });

  test("upload writes content with the right path and content-type", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });

    const result = await files.upload("docs/a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(result.etag).toMatch(/^etag-/u);

    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/me/drive/root:/docs/a.txt:/content");
    expect(putCall?.[2]?.["Content-Type"]).toBe("text/plain");
  });

  test("upload encodes special characters in path segments", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("docs/a b.txt", "x", { contentType: "text/plain" });
    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/me/drive/root:/docs/a%20b.txt:/content");
  });

  test("upload rejects metadata", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { metadata: { foo: "bar" } })
    ).rejects.toThrow(/metadata.*not supported/iu);
  });

  test("upload rejects cacheControl", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("a.txt", "hi", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl.*not supported/iu);
  });

  test("upload with publicByDefault calls createLink", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hello");

    const linkCall = dispatchPost.mock.calls.find(
      (c) =>
        typeof c[0] === "string" && (c[0] as string).endsWith("/createLink")
    );

    expect(linkCall).toBeDefined();
    const body = linkCall?.[1] as { scope: string; type: string };
    expect(body.scope).toBe("anonymous");
    expect(body.type).toBe("view");
  });

  test("upload over the 250 MiB simple-upload limit uses a chunked session", async () => {
    const originalFetch = globalThis.fetch;
    let chunks = 0;
    globalThis.fetch = ((_input: string | URL | Request) => {
      chunks += 1;

      return Promise.resolve(
        Response.json(
          { eTag: '"big-etag"', name: "big.bin", size: 251 * 1024 * 1024 },
          { status: 200 }
        )
      );
    }) as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      const big = new Uint8Array(251 * 1024 * 1024);
      const r = await files.upload("big.bin", big);
      expect(r.etag).toBe("big-etag");
      expect(r.size).toBe(251 * 1024 * 1024);
      // 251 MiB at the default 10 MiB range = 26 chunked PUTs via fetch.
      expect(chunks).toBe(Math.ceil((251 * 1024 * 1024) / (10 * 1024 * 1024)));
      // The single-request content PUT path is not used for sessions.
      expect(dispatchPut.mock.calls.length).toBe(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("multipart: true forces a chunked upload session for small bodies", async () => {
    const originalFetch = globalThis.fetch;
    const ranges: (string | undefined)[] = [];
    globalThis.fetch = ((
      _input: string | URL | Request,
      init?: RequestInit
    ) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      ranges.push(headers["Content-Range"]);

      return Promise.resolve(
        Response.json(
          {
            eTag: '"session-etag"',
            lastModifiedDateTime: new Date(STABLE_MODIFIED_MS).toISOString(),
            name: "doc.bin",
            size: 5,
          },
          { status: 201 }
        )
      );
    }) as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      const r = await files.upload("doc.bin", "hello", { multipart: true });

      const sessionCall = dispatchPost.mock.calls.find(
        (c) =>
          typeof c[0] === "string" &&
          (c[0] as string).endsWith("/createUploadSession")
      );

      expect(sessionCall).toBeDefined();
      expect(dispatchPut.mock.calls.length).toBe(0);
      expect(r.etag).toBe("session-etag");
      expect(r.size).toBe(5);
      // A 5-byte body fits in one chunk spanning the whole range.
      expect(ranges).toEqual(["bytes 0-4/5"]);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("upload uses default content-type for binary bodies", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const bytes = new Uint8Array([1, 2, 3]);
    const r = await files.upload("bin.dat", bytes);
    expect(r.contentType).toBe("application/octet-stream");
  });

  test("upload accepts a ReadableStream body and collects all chunks", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const enc = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(enc.encode("chunk-1-"));
        controller.enqueue(enc.encode("chunk-2"));
        controller.close();
      },
    });

    const r = await files.upload("streamed.txt", stream);
    expect(r.size).toBe("chunk-1-chunk-2".length);
    const f = await files.download("streamed.txt");
    expect(await f.text()).toBe("chunk-1-chunk-2");
  });

  test("upload accepts an ArrayBuffer body", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const ab = new TextEncoder().encode("ab-body").buffer as ArrayBuffer;
    const r = await files.upload("ab.bin", ab);
    expect(r.size).toBe("ab-body".length);
  });

  test("upload accepts a non-Uint8Array view and sends only its window", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const backing = new TextEncoder().encode("xxview-bodyxx");
    const view = new DataView(backing.buffer, 2, "view-body".length);
    const r = await files.upload("view.bin", view);
    expect(r.size).toBe("view-body".length);
    expect(r.contentType).toBe("application/octet-stream");
    const f = await files.download("view.bin");
    expect(await f.text()).toBe("view-body");
  });

  test("upload accepts a Blob body and inherits its type", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const blob = new Blob(["blob-body"], { type: "application/x-test" });
    const r = await files.upload("blob.dat", blob);
    expect(r.contentType).toBe("application/x-test");
    expect(r.size).toBe("blob-body".length);
  });

  test("download returns bytes and metadata", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const f = await files.download("a.txt");
    expect(await f.text()).toBe("hi");
    expect(f.type).toBe("text/plain");
    expect(f.lastModified).toBe(STABLE_MODIFIED_MS);
    expect(f.etag).toMatch(/^etag-/u);
  });

  test("download (stream) returns a web stream", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "stream-me");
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

    expect(total).toBe("stream-me".length);
  });

  test("download (stream) converts a Node Readable from a custom client", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "node-me");
    dispatchGet.mockImplementationOnce((path, responseType) =>
      defaultGet(path, responseType)
    );
    dispatchGet.mockImplementationOnce(() =>
      Promise.resolve(Readable.from([Buffer.from("node-me")]))
    );
    const f = await files.download("a.txt", { as: "stream" });
    expect(await f.text()).toBe("node-me");
  });

  // `ResponseType.ARRAYBUFFER` hands back a Buffer under Node, and a custom
  // client may answer with another view or with text.
  test.each([
    ["a Buffer", () => Buffer.from("payload")],
    [
      "a DataView window",
      () => new DataView(new TextEncoder().encode("xxpayloadxx").buffer, 2, 7),
    ],
    ["a string", () => "payload"],
  ] as [string, () => unknown][])(
    "download reads %s content payload",
    async (_label, payload) => {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("a.txt", "payload");
      dispatchGet.mockImplementationOnce((path, responseType) =>
        defaultGet(path, responseType)
      );
      dispatchGet.mockImplementationOnce(() => Promise.resolve(payload()));
      const f = await files.download("a.txt");
      expect(await f.text()).toBe("payload");
      expect(f.size).toBe(7);
    }
  );

  test("download rejects a content payload that is neither bytes nor text", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "payload");
    dispatchGet.mockImplementationOnce((path, responseType) =>
      defaultGet(path, responseType)
    );
    dispatchGet.mockImplementationOnce(() =>
      Promise.resolve({ unexpected: true })
    );
    await expect(files.download("a.txt")).rejects.toMatchObject({
      code: "Provider",
      message: "onedrive: unexpected response payload shape",
    });
  });

  test("download (stream) with a range reports the slice length", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "0123456789");

    const f = await files.download("a.txt", {
      as: "stream",
      range: { start: 7 },
    });

    // 10-byte object, bytes 7..EOF → 3 bytes.
    expect(f.size).toBe(3);
  });

  test("head returns plain metadata without touching the body", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const f = await files.head("a.txt");
    expect(f.key).toBe("a.txt");
    expect(f.contentType).toBe("text/plain");
    expect(f.size).toBe(2);
    expect("text" in f).toBe(false);

    // head() never requests /content — only the metadata GET.
    const contentGets = dispatchGet.mock.calls.filter(
      (c) => typeof c[0] === "string" && (c[0] as string).endsWith("/content")
    );

    expect(contentGets.length).toBe(0);
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.exists("a.txt")).resolves.toBe(true);
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("delete is idempotent on missing keys", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.delete("ghost.txt");
  });

  test("delete removes existing item", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi");
    await files.delete("a.txt");
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("head and exists report a folder path as NotFound", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    store.set("photos", {
      id: "fold-1",
      isFolder: true,
      name: "photos",
      size: 4096,
    });
    await expect(files.exists("photos")).resolves.toBe(false);
    await expect(files.head("photos")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("list returns immediate-children files only and filters folders", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "x");
    await files.upload("b.txt", "x");
    // Inject a folder directly to verify it gets filtered out.
    store.set("subdir", {
      id: "fold-1",
      isFolder: true,
      name: "subdir",
      size: 0,
    });
    const all = await files.list();
    expect(all.items.map((i) => i.key).toSorted()).toEqual(["a.txt", "b.txt"]);
  });

  test("a delimiter surfaces folders as common prefixes", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "x");
    store.set("photos", {
      id: "fold-1",
      isFolder: true,
      name: "photos",
      size: 0,
    });
    const r = await files.list({ delimiter: "/" });
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
    expect(r.prefixes).toEqual(["photos/"]);
  });

  test("list applies prefix filter client-side", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("alpha.txt", "x");
    await files.upload("beta.txt", "x");
    const r = await files.list({ prefix: "alp" });
    expect(r.items.map((i) => i.key)).toEqual(["alpha.txt"]);
  });

  test("a prefix with a folder part lists that folder with full keys", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("top.txt", "x");
    await files.upload("photos/cover.jpg", "x");
    await files.upload("photos/cat.jpg", "x");
    store.set("photos/2024", {
      id: "fold-2",
      isFolder: true,
      name: "2024",
      size: 0,
    });
    const folded = await files.list({ delimiter: "/", prefix: "photos/" });
    expect(folded.items.map((i) => i.key).toSorted()).toEqual([
      "photos/cat.jpg",
      "photos/cover.jpg",
    ]);
    expect(folded.prefixes).toEqual(["photos/2024/"]);
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root:/photos:/children"
    );
    // The remainder after the last "/" filters by child name.
    const filtered = await files.list({ prefix: "photos/ca" });
    expect(filtered.items.map((i) => i.key)).toEqual(["photos/cat.jpg"]);
    // Following a returned folder prefix lists that folder.
    const nested = await files.list({ delimiter: "/", prefix: "photos/2024/" });
    expect(nested.items).toEqual([]);
  });

  test("a Files client prefix lists the matching folder", async () => {
    const files = new Files({ adapter: onedrive(baseOpts), prefix: "tenant" });
    await files.upload("a.txt", "x");
    const r = await files.list();
    expect(r.items.map((i) => i.key)).toEqual(["a.txt"]);
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root:/tenant:/children"
    );
  });

  test("a prefix into a missing folder lists nothing; a missing root still throws", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    dispatchGet.mockImplementationOnce(() =>
      Promise.reject(new GraphError(404, "itemNotFound"))
    );
    expect(await files.list({ prefix: "ghost/" })).toEqual({ items: [] });
    dispatchGet.mockImplementationOnce(() =>
      Promise.reject(new GraphError(404, "itemNotFound"))
    );
    await expect(files.list({ prefix: "gh" })).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("a prefix with dot segments is rejected", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(files.list({ prefix: "../x/" })).rejects.toMatchObject({
      code: "Invalid",
    });
    expect(dispatchGet).not.toHaveBeenCalled();
  });

  test("a folder prefix nests under rootFolderPath", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, rootFolderPath: "base" }),
    });

    await files.list({ prefix: "docs/" });
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root:/base/docs:/children"
    );
  });

  test("list propagates @odata.nextLink as cursor", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    dispatchGet.mockImplementationOnce(() =>
      Promise.resolve({
        "@odata.nextLink":
          "https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=abc",
        value: [],
      })
    );
    const r = await files.list();
    expect(r.cursor).toBe(
      "https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=abc"
    );
  });

  test("list only follows cursors bound to the configured root", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, rootFolderPath: "safe" }),
    });

    await expect(
      files.list({
        cursor:
          "https://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=abc",
      })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringContaining("cursor"),
    });
    expect(dispatchGet).not.toHaveBeenCalled();

    await files.list({
      cursor:
        "https://graph.microsoft.com/v1.0/me/drive/root:/safe:/children?$skiptoken=abc",
    });
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root:/safe:/children?$skiptoken=abc"
    );
  });

  test("list follows the nextLink of a client set up for the beta API", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, rootFolderPath: "safe" }),
    });

    await files.list({
      cursor:
        "https://graph.microsoft.com/beta/me/drive/root:/safe:/children?$skiptoken=abc",
    });
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root:/safe:/children?$skiptoken=abc"
    );

    // Still bound to the configured root.
    await expect(
      files.list({
        cursor:
          "https://graph.microsoft.com/beta/me/drive/root/children?$skiptoken=abc",
      })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("list follows a nextLink that percent-encodes its path differently", async () => {
    // Graph hands back a site id's commas, and `@ , ; = + $ &` in folder
    // names, literal; the adapter's own path encodes them.
    const files = new Files({
      adapter: onedrive({
        ...baseOpts,
        rootFolderPath: "a@b,c;d=e+f$g&h",
        siteId: "contoso.sharepoint.com,1111,2222",
      }),
    });

    const nextLink =
      "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com,1111,2222/drive/root:/a@b,c;d=e+f$g&h:/children?$skiptoken=abc";

    await files.list({ cursor: nextLink });
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/sites/contoso.sharepoint.com,1111,2222/drive/root:/a@b,c;d=e+f$g&h:/children?$skiptoken=abc"
    );

    // Decoding doesn't widen what a cursor may point at: another folder, or
    // a path with a malformed escape, is still refused.
    for (const cursor of [
      "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com,1111,2222/drive/root:/other:/children?$skiptoken=abc",
      "https://graph.microsoft.com/v1.0/sites/contoso.sharepoint.com,1111,2222/drive/root:/a@b,c;d=e+f$g&h%E0%A4%A:/children",
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one cursor per iteration, sequential by design
      await expect(files.list({ cursor })).rejects.toMatchObject({
        code: "Invalid",
      });
    }
  });

  test.each([
    [
      "a non-https URL",
      "http://graph.microsoft.com/v1.0/me/drive/root/children?$skiptoken=abc",
    ],
    [
      "a URL outside the Graph API",
      "https://graph.microsoft.com/v2.0/me/drive/root/children?$skiptoken=abc",
    ],
    [
      "an unparseable URL",
      "https://[graph.microsoft.com/v1.0/me/drive/root/children",
    ],
    ["a relative path", "me/drive/root/children?$skiptoken=abc"],
  ])("list refuses a cursor that is %s", async (_label, cursor) => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(files.list({ cursor })).rejects.toMatchObject({
      code: "Invalid",
      message: "onedrive: list cursor does not match this adapter root",
    });
    expect(dispatchGet).not.toHaveBeenCalled();
  });

  test("list sends limit as Graph's $top on the first page only", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.list({ limit: 2 });
    expect(topCalls).toEqual([{ path: "/me/drive/root/children", top: 2 }]);
    // A cursor is Graph's nextLink, which already carries the page size.
    await files.list({
      cursor:
        "https://graph.microsoft.com/v1.0/me/drive/root/children?$top=2&$skiptoken=abc",
      limit: 2,
    });
    expect(dispatchGet.mock.calls.at(-1)?.[0]).toBe(
      "/me/drive/root/children?$top=2&$skiptoken=abc"
    );
    expect(topCalls).toHaveLength(1);
  });

  test("copy creates new item at destination and polls monitor URL", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(
        Response.json(
          { status: "completed" },
          {
            headers: { "Content-Type": "application/json" },
            status: 200,
          }
        )
      )) as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("from.txt", "hi");
      await files.copy("from.txt", "to.txt");
      const head = await files.head("to.txt");
      expect(head.key).toBe("to.txt");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy treats a 2xx with no monitor Location as already done", async () => {
    // Some configurations answer the copy with the new item directly.
    const originalFetch = globalThis.fetch;

    const monitorPoll = mock(() =>
      Promise.resolve(Response.json({ status: "completed" }))
    );

    globalThis.fetch = monitorPoll as unknown as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("from.txt", "hi");
      dispatchPost.mockImplementationOnce(() =>
        Promise.resolve(
          Response.json({ id: "copied", name: "to.txt" }, { status: 200 })
        )
      );
      await files.copy("from.txt", "to.txt");
      expect(
        dispatchPost.mock.calls.filter(([path]) => path.endsWith("/copy"))
      ).toHaveLength(1);
      expect(monitorPoll).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy maps a raw 404 response to NotFound", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("missing.txt", "hi");
    dispatchPost.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "itemNotFound", message: "The item is gone" } },
          { status: 404 }
        )
      )
    );
    await expect(files.copy("missing.txt", "to.txt")).rejects.toMatchObject({
      code: "NotFound",
      message: "The item is gone",
    });
  });

  test("copy maps a raw 409 response with a non-JSON body to Conflict", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("from.txt", "hi");
    dispatchPost.mockImplementationOnce(() =>
      Promise.resolve(new Response("<html>conflict</html>", { status: 409 }))
    );
    await expect(files.copy("from.txt", "to.txt")).rejects.toMatchObject({
      code: "Conflict",
      message: "onedrive: copy returned 409",
    });
  });

  test("copy times out when monitor never reports completed", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(
        Response.json(
          { percentageComplete: 50, status: "inProgress" },
          {
            headers: { "Content-Type": "application/json" },
            status: 202,
          }
        )
      )) as typeof fetch;

    try {
      const files = new Files({
        adapter: onedrive({ ...baseOpts, copyTimeoutMs: 50 }),
      });

      await files.upload("from.txt", "hi");
      // Permanent: the copy job may still finish, so a retry would start a
      // second one — `retries` must not re-send it.
      await expect(
        files.copy("from.txt", "to.txt", { retries: 3 })
      ).rejects.toMatchObject({
        code: "Provider",
        message: expect.stringMatching(/did not finish within 50ms/u),
        permanent: true,
      });
      expect(
        dispatchPost.mock.calls.filter(([path]) => path.endsWith("/copy"))
      ).toHaveLength(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy maps a failed monitor response to a provider error", async () => {
    // The monitor poll's non-OK branch reads the body for context but guards
    // it with `.catch(() => "")`; force `text()` to reject so that fallback
    // arrow fires and the copy still surfaces a Provider error.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve({
        json: () => Promise.resolve({}),
        ok: false,
        status: 500,
        statusText: "Server Error",
        text: () => Promise.reject(new Error("monitor body errored")),
      })) as unknown as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("from.txt", "hi");

      const err = await files
        .copy("from.txt", "to.txt")
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toMatch(
        /copy monitor failed \(500\)/u
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy tolerates an unreadable monitor JSON body while polling", async () => {
    // When the monitor returns 202 but its JSON body can't be parsed, the
    // `.catch(() => ({}))` fallback yields an empty status so polling keeps
    // going until the (short) timeout fires.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve({
        json: () => Promise.reject(new Error("not json")),
        ok: true,
        status: 202,
        statusText: "Accepted",
        text: () => Promise.resolve(""),
      })) as unknown as typeof fetch;

    try {
      const files = new Files({
        adapter: onedrive({ ...baseOpts, copyTimeoutMs: 50 }),
      });

      await files.upload("from.txt", "hi");
      await expect(files.copy("from.txt", "to.txt")).rejects.toThrow(
        /did not finish/iu
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy reports a failed copy operation from the monitor status", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(
        Response.json(
          { error: { message: "copy blew up" }, status: "failed" },
          { headers: { "Content-Type": "application/json" }, status: 200 }
        )
      )) as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("from.txt", "hi");

      const err = await files
        .copy("from.txt", "to.txt")
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toBe("copy blew up");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy classifies a failed monitor job by its Graph error code", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve(
        Response.json(
          { errorCode: "accessDenied", status: "failed" },
          { status: 200 }
        )
      )) as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("from.txt", "hi");
      await expect(files.copy("from.txt", "to.txt")).rejects.toMatchObject({
        code: "Unauthorized",
        message: "onedrive: copy operation failed",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("copy asks Graph to replace an existing destination file", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("from.txt", "new");
    await files.upload("to.txt", "older");
    await withCompletedCopyMonitor(() => files.copy("from.txt", "to.txt"));
    expect(queryCalls).toEqual([
      {
        path: "/me/drive/root:/from.txt:/copy",
        query: { "@microsoft.graph.conflictBehavior": "replace" },
      },
    ]);
    expect(await sizeOf(files, "to.txt")).toBe(3);
    expect(dispatchDelete).not.toHaveBeenCalled();
  });

  test("copy falls back to delete-then-copy when Graph ignores replace (OneDrive personal)", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("from.txt", "new");
    await files.upload("to.txt", "older");
    const destinationId = store.get("to.txt")?.id;
    dispatchPost.mockImplementationOnce(() =>
      Promise.resolve(
        Response.json(
          { error: { code: "nameAlreadyExists", message: "exists" } },
          { status: 409 }
        )
      )
    );
    await withCompletedCopyMonitor(() => files.copy("from.txt", "to.txt"));
    expect(dispatchDelete.mock.calls).toEqual([
      [`/me/drive/items/${destinationId}`],
    ]);
    expect(await sizeOf(files, "to.txt")).toBe(3);
  });

  test("a conflict with no existing destination is not retried", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("from.txt", "new");
    dispatchPost.mockImplementationOnce(() =>
      Promise.resolve(new Response(null, { status: 409 }))
    );
    await expect(files.copy("from.txt", "to.txt")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(dispatchDelete).not.toHaveBeenCalled();
  });

  test("copy refuses a folder source as NotFound and a folder destination as Conflict", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    store.set("photos", {
      id: "fold-1",
      isFolder: true,
      name: "photos",
      size: 0,
    });
    await files.upload("photos/a.jpg", "a");
    await files.upload("from.txt", "x");
    await expect(files.copy("photos", "backup")).rejects.toMatchObject({
      code: "NotFound",
    });
    await expect(files.copy("from.txt", "photos")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(
      dispatchPost.mock.calls.filter(([path]) => path.endsWith("/copy"))
    ).toHaveLength(0);
    expect(dispatchDelete).not.toHaveBeenCalled();
  });

  test("copy onto the same item under another casing is a Conflict, never a replace", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "a");
    // Graph resolves paths case-insensitively.
    store.set("A.txt", store.get("a.txt") as FakeItem);
    await expect(files.copy("a.txt", "A.txt")).rejects.toMatchObject({
      code: "Conflict",
    });
    expect(dispatchPost).not.toHaveBeenCalled();
  });

  test("copy and move into a folder that doesn't exist yet create it first", async () => {
    await withCompletedCopyMonitor(async () => {
      const files = new Files({
        adapter: onedrive({ ...baseOpts, rootFolderPath: "app" }),
      });

      await files.upload("a.txt", "hello");
      await files.copy("a.txt", "new/deep/b.txt");
      expect(store.get("app")?.isFolder).toBe(true);
      expect(store.get("app/new")?.isFolder).toBe(true);
      expect(store.get("app/new/deep")?.isFolder).toBe(true);
      await expect(
        files.download("new/deep/b.txt").then((f) => f.text())
      ).resolves.toBe("hello");

      // A partly existing chain only creates what's missing; an existing
      // destination folder skips the walk entirely.
      await files.move("new/deep/b.txt", "new/other/c.txt");
      expect(store.get("app/new/other")?.isFolder).toBe(true);
      expect(store.has("app/new/deep/b.txt")).toBe(false);
      dispatchPost.mockClear();
      await files.copy("a.txt", "new/other/d.txt");
      expect(
        dispatchPost.mock.calls
          .map((c) => String(c[0]))
          .filter((p) => p.endsWith("/children"))
      ).toEqual([]);
    });
  });

  test("copy to a top-level key under rootFolderPath targets the root folder", async () => {
    await withCompletedCopyMonitor(async () => {
      const files = new Files({
        adapter: onedrive({ ...baseOpts, rootFolderPath: "app" }),
      });

      await files.upload("a.txt", "hello");
      await files.copy("a.txt", "b.txt");

      const copyCall = dispatchPost.mock.calls.find(([path]) =>
        path.endsWith("/copy")
      );

      expect(copyCall?.[1]).toEqual({
        name: "b.txt",
        parentReference: { path: "/drive/root:/app" },
      });
      await expect(files.download("b.txt").then((f) => f.text())).resolves.toBe(
        "hello"
      );
    });
  });

  test("copy under a file that's in the way of the folder chain fails loudly", async () => {
    await withCompletedCopyMonitor(async () => {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await files.upload("a.txt", "hello");
      await files.upload("f", "a file, not a folder");
      await expect(files.copy("a.txt", "f/sub/b.txt")).rejects.toMatchObject({
        code: "NotFound",
      });
      expect(
        dispatchPost.mock.calls.some((c) => String(c[0]).endsWith("/copy"))
      ).toBe(false);
    });
  });

  test("delete of a folder's key is a no-op, never a recursive DELETE", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    store.set("photos", {
      id: "fold-1",
      isFolder: true,
      name: "photos",
      size: 0,
    });
    await files.upload("photos/a.jpg", "a");
    await files.delete("photos");
    expect(dispatchDelete).not.toHaveBeenCalled();
    expect(store.has("photos/a.jpg")).toBe(true);
  });

  test("delete falls back to the item path when Graph returns no id", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "a");
    dispatchGet.mockImplementationOnce(() =>
      Promise.resolve({ file: {}, name: "a.txt" })
    );
    await files.delete("a.txt");
    expect(dispatchDelete.mock.calls).toEqual([["/me/drive/root:/a.txt:"]]);
  });

  test("delete is idempotent when the item vanishes between lookup and DELETE", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi");
    dispatchDelete.mockImplementationOnce(() =>
      Promise.reject(new GraphError(404, "itemNotFound"))
    );
    await expect(files.delete("a.txt")).resolves.toBeUndefined();
    expect(dispatchDelete).toHaveBeenCalledTimes(1);
  });

  test("delete surfaces a non-NotFound lookup error", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    dispatchGet.mockImplementationOnce(() =>
      Promise.reject(new GraphError(403, "denied"))
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
    expect(dispatchDelete).not.toHaveBeenCalled();
  });

  test.each(["", "/", "photos/"])(
    "object verbs refuse the root/folder-shaped key %p as Invalid",
    async (key) => {
      for (const rootFolderPath of [undefined, "app-root"]) {
        const files = new Files({
          adapter: onedrive({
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
      }

      expect(dispatchDelete).not.toHaveBeenCalled();
      expect(dispatchPost).not.toHaveBeenCalled();
      expect(dispatchPut).not.toHaveBeenCalled();
    }
  );

  test("upload session maps a failed chunk PUT to a provider error", async () => {
    // Force the upload-session chunk PUT (plain fetch) to fail with a body
    // whose `text()` rejects, exercising the `.catch(() => "")` fallback.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = ((_input: string | URL | Request) =>
      Promise.resolve({
        ok: false,
        status: 507,
        statusText: "Insufficient Storage",
        text: () => Promise.reject(new Error("chunk body errored")),
      })) as unknown as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });

      const err = await files
        .upload("doc.bin", "hello", { multipart: true })
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Provider");
      expect((err as FilesError).message).toMatch(
        /upload session chunk failed \(507\)/u
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a multipart upload fails loudly when Graph returns no session uploadUrl", async () => {
    const originalFetch = globalThis.fetch;

    const chunkPut = mock(() =>
      Promise.resolve(new Response(null, { status: 202 }))
    );

    globalThis.fetch = chunkPut as unknown as typeof fetch;

    try {
      dispatchPost.mockImplementationOnce(() => Promise.resolve({}));
      const files = new Files({ adapter: onedrive(baseOpts) });
      await expect(
        files.upload("doc.bin", "hello", { multipart: true })
      ).rejects.toMatchObject({
        code: "Provider",
        message: "onedrive: createUploadSession response missing uploadUrl",
      });
      expect(chunkPut).not.toHaveBeenCalled();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("a multipart upload whose chunks never return a drive item is a provider error", async () => {
    // Every chunk PUT answers 202 ("more expected"), so the session never
    // hands back the created item.
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 202 })
      )) as unknown as typeof fetch;

    try {
      const files = new Files({ adapter: onedrive(baseOpts) });
      await expect(
        files.upload("doc.bin", "hello", { multipart: true })
      ).rejects.toMatchObject({
        code: "Provider",
        message:
          "onedrive: upload session completed without returning a drive item",
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("url throws when publicByDefault is false", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await files.upload("a.txt", "hi");
    await expect(files.url("a.txt")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/publicByDefault/u),
    });
  });

  test("url throws on responseContentDisposition", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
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

  test("url returns share link when publicByDefault is true", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    const url = await files.url("a.txt");
    expect(url).toMatch(/^https:\/\/share\.example\.com\//u);
  });

  test("url surfaces a createLink response without a webUrl as a provider error", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    dispatchPost.mockImplementationOnce(() => Promise.resolve({ link: {} }));
    await expect(files.url("a.txt")).rejects.toMatchObject({
      code: "Provider",
      message: "onedrive: createLink response missing link.webUrl",
    });
  });

  test("url maps a Graph createLink failure", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
    });

    await expect(files.url("ghost.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("declares its capabilities", () => {
    for (const publicByDefault of [false, true]) {
      const caps = new Files({
        adapter: onedrive({ ...baseOpts, publicByDefault }),
      }).capabilities;

      expect(caps.cacheControl).toBe(false);
      expect(caps.delimiter).toBe("slash");
      expect(caps.metadata).toBe(false);
      expect(caps.rangeRead).toBe(true);
      expect(caps.resumable).toBe(true);
      expect(caps.serverSideCopy).toBe(true);
      // A Graph upload session binds neither a size limit nor a Content-Type.
      expect(caps.signedUpload).toEqual({
        contentType: false,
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
      expect(caps.publicUrl).toBe(publicByDefault);
      expect(caps.uploadProgress).toBe(false);
    }
  });

  test("url refuses expiresIn even in the public-link mode", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, publicByDefault: true }),
    });

    await files.upload("a.txt", "hi");
    await expect(files.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/expiresIn/u),
    });
  });

  test("only the / delimiter is accepted", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(files.list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/only the "\/" delimiter/u),
    });
    await expect(
      onedrive(baseOpts).list({ delimiter: "|" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(
        /^onedrive: only supports the "\/" delimiter/u
      ),
    });
  });

  test("signedUploadUrl returns the createUploadSession uploadUrl as PUT", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    const out = await files.signedUploadUrl("a.txt", { expiresIn: 3600 });
    expect(out).toEqual({
      method: "PUT",
      url: "https://sn3302.up.1drv.com/up/session/a.txt",
    });

    const sessionCall = dispatchPost.mock.calls.find(
      (c) =>
        typeof c[0] === "string" &&
        (c[0] as string).endsWith("/createUploadSession")
    );

    expect(sessionCall).toBeDefined();
    const body = sessionCall?.[1] as { item: { name: string } };
    expect(body.item.name).toBe("a.txt");
  });

  test("signedUploadUrl rejects maxSize before creating a Graph session", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600, maxSize: 1024 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
    expect(dispatchPost).not.toHaveBeenCalled();
  });

  test("signedUploadUrl rejects contentType before creating a Graph session", async () => {
    // Graph upload sessions don't bind a Content-Type, so a header would only
    // be advisory — the contract says to fail loud instead.
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", {
        contentType: "text/plain",
        expiresIn: 3600,
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/contentType.*not supported/iu),
    });
    expect(dispatchPost).not.toHaveBeenCalled();
  });

  test("signedUploadUrl rejects minSize before creating a Graph session", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600, minSize: 1 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*minSize|content-length-range/iu),
    });
    expect(dispatchPost).not.toHaveBeenCalled();
  });

  test("signedUploadUrl fails loudly when Graph returns no session uploadUrl", async () => {
    dispatchPost.mockImplementationOnce(() => Promise.resolve({}));
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600 })
    ).rejects.toMatchObject({
      code: "Provider",
      message: "onedrive: createUploadSession response missing uploadUrl",
    });
  });

  test("signedUploadUrl maps a Graph session failure", async () => {
    dispatchPost.mockImplementationOnce(() =>
      Promise.reject(new GraphError(403, "accessDenied"))
    );
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.signedUploadUrl("a.txt", { expiresIn: 3600 })
    ).rejects.toMatchObject({ code: "Unauthorized" });
  });

  test("rootFolderPath nests virtual keys under the configured folder", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, rootFolderPath: "/SDK Storage/" }),
    });

    await files.upload("a.txt", "hi", { contentType: "text/plain" });
    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/me/drive/root:/SDK%20Storage/a.txt:/content");
  });

  test("rootFolderPath rejects dot segments in configured roots and keys", async () => {
    expect(() =>
      onedrive({ ...baseOpts, rootFolderPath: "../SDK Storage" })
    ).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: expect.stringMatching(/rootFolderPath must not contain/u),
      })
    );

    const files = new Files({
      adapter: onedrive({ ...baseOpts, rootFolderPath: "SDK Storage" }),
    });

    await expect(files.download("../secret.txt")).rejects.toThrow(
      /key must not contain/u
    );
    await expect(files.upload("docs/../secret.txt", "x")).rejects.toThrow(
      /key must not contain/u
    );
    expect(dispatchGet).not.toHaveBeenCalled();
    expect(dispatchPut).not.toHaveBeenCalled();
  });

  test("driveId option targets /drives/{id}", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, driveId: "drv-123" }),
    });

    await files.upload("a.txt", "hi");
    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/drives/drv-123/root:/a.txt:/content");
  });

  test("siteId option targets /sites/{id}/drive", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, siteId: "site-abc" }),
    });

    await files.upload("a.txt", "hi");
    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/sites/site-abc/drive/root:/a.txt:/content");
  });

  test("userId option targets /users/{id}/drive", async () => {
    const files = new Files({
      adapter: onedrive({ ...baseOpts, userId: "user-xyz" }),
    });

    await files.upload("a.txt", "hi");
    const [putCall] = dispatchPut.mock.calls;
    expect(putCall?.[0]).toBe("/users/user-xyz/drive/root:/a.txt:/content");
  });

  // mapGraphError covers status codes (404/401/403/409/412) and named codes
  // ("itemNotFound", "InvalidAuthenticationToken", "nameAlreadyExists").
  test.each([
    [404, null, "NotFound"],
    [401, null, "Unauthorized"],
    [403, null, "Unauthorized"],
    [409, null, "Conflict"],
    [412, null, "Conflict"],
    [500, null, "Provider"],
    [-1, "itemNotFound", "NotFound"],
    [-1, "InvalidAuthenticationToken", "Unauthorized"],
    [-1, "nameAlreadyExists", "Conflict"],
  ] as const)(
    "mapGraphError classifies status=%p code=%p as %s",
    async (status, code, expectedCode) => {
      const files = new Files({ adapter: onedrive(baseOpts) });
      dispatchGet.mockImplementationOnce(() => {
        const e = new GraphError(status as number, "boom");

        if (code) {
          e.code = code as string;
        }

        return Promise.reject(e);
      });
      const err = await files.head("a.txt").catch((error: unknown) => error);
      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe(expectedCode);
    }
  );

  test("mapGraphError extracts message from GraphError.body.error.message", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    dispatchGet.mockImplementationOnce(() => {
      const e = new GraphError(404, "fallback");
      e.body = { error: { message: "Item not found in drive root." } };
      e.code = "itemNotFound";

      return Promise.reject(e);
    });
    const err = await files.head("a.txt").catch((error: unknown) => error);
    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).message).toBe("Item not found in drive root.");
    expect((err as FilesError).code).toBe("NotFound");
  });

  test("mapGraphError reports a 416 as a range past the end", () => {
    const err = mapGraphError(new GraphError(416, "InvalidRange"));
    expect(err.code).toBe("Invalid");
  });

  test("mapGraphError classifies plain error objects via statusCode", () => {
    const err = mapGraphError({ message: "missing", statusCode: 404 });
    expect(err).toBeInstanceOf(FilesError);
    expect(err.code).toBe("NotFound");
    expect(err.message).toBe("missing");
  });

  test("mapGraphError falls back to status when statusCode is absent", () => {
    const err = mapGraphError({ message: "no perms", status: 403 });
    expect(err.code).toBe("Unauthorized");
    expect(err.message).toBe("no perms");
  });

  test("mapGraphError uses the code field when no status is provided", () => {
    const err = mapGraphError({ code: "nameAlreadyExists" });
    expect(err.code).toBe("Conflict");
    expect(err.message).toBe("Conflict");
  });

  test("mapGraphError defaults to Provider for opaque errors", () => {
    const err = mapGraphError({});
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("OneDrive error");
  });

  test.each(["boom", 42, null, undefined])(
    "mapGraphError wraps the non-object cause %p as a generic Provider error",
    (cause) => {
      const err = mapGraphError(cause);
      expect(err.code).toBe("Provider");
      expect(err.message).toBe("OneDrive error");
      expect(err.cause).toBe(cause);
    }
  );

  test("mapGraphError passes existing FilesError through unchanged", () => {
    const original = new FilesError("NotFound", "already mapped");
    expect(mapGraphError(original)).toBe(original);
  });
});

describe("onedrive resumable uploads", () => {
  const CHUNK = 320 * 1024;
  let restoreFetch: () => void;
  afterEach(() => {
    restoreFetch?.();
  });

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

  const driveItem = () =>
    Response.json(
      {
        eTag: '"od-etag"',
        file: { mimeType: "application/octet-stream" },
        lastModifiedDateTime: new Date(STABLE_MODIFIED_MS).toISOString(),
        name: "doc.bin",
        size: CHUNK + 5,
      },
      { status: 201 }
    );

  test("probing before the session starts is Invalid, not a retryable Provider", async () => {
    const driver = onedrive(baseOpts).resumableUpload("doc.bin", {});
    await expect(driver.probe()).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/not started/u),
    });
  });

  test("discarding before the session starts sends nothing", async () => {
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      return new Response(null, { status: 204 });
    });
    const driver = onedrive(baseOpts).resumableUpload("doc.bin", {});
    await expect(driver.discard()).resolves.toBeUndefined();
    expect(methods).toEqual([]);
  });

  test("partSize is capped at Graph's 60 MiB fragment maximum", () => {
    const driver = onedrive(baseOpts).resumableUpload("doc.bin", {
      multipart: { partSize: 100 * 1024 * 1024 },
    });

    expect(driver.partSize).toBe(60 * 1024 * 1024);
    expect(driver.partSize % CHUNK).toBe(0);
  });

  test("fresh upload creates a session and PUTs chunks", async () => {
    const ranges: string[] = [];
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      ranges.push(range);

      return range.startsWith(`bytes 0-${CHUNK - 1}`)
        ? new Response(null, { status: 202 })
        : driveItem();
    });
    const files = new Files({ adapter: onedrive(baseOpts) });
    const control = new UploadControl();

    const result = await files.upload("doc.bin", new Uint8Array(CHUNK + 5), {
      control,
      multipart: { partSize: CHUNK },
    });

    expect(result.etag).toBe("od-etag");
    expect(control.status).toBe("completed");
    expect(ranges).toEqual([
      `bytes 0-${CHUNK - 1}/${CHUNK + 5}`,
      `bytes ${CHUNK}-${CHUNK + 4}/${CHUNK + 5}`,
    ]);
    expect(control.session?.provider).toBe("onedrive");
  });

  test("resume reads nextExpectedRanges then sends the rest", async () => {
    const puts: string[] = [];
    installFetch((_url, init) => {
      if (init.method === "GET") {
        return Response.json({ nextExpectedRanges: [`${CHUNK}-`] });
      }

      puts.push(
        (init.headers as Record<string, string>)["Content-Range"] ?? ""
      );

      return driveItem();
    });
    const files = new Files({ adapter: onedrive(baseOpts) });

    const token: ResumableUploadSession = {
      itemPath: "doc.bin",
      provider: "onedrive",
      uploadUrl: "https://sn3302.up.1drv.com/up/session/doc.bin",
    };

    const result = await files.upload("doc.bin", new Uint8Array(CHUNK + 5), {
      control: UploadControl.from(token),
      multipart: { partSize: CHUNK },
    });

    expect(result.size).toBe(CHUNK + 5);
    expect(puts).toEqual([`bytes ${CHUNK}-${CHUNK + 4}/${CHUNK + 5}`]);
  });

  test("resuming an untrusted uploadUrl is rejected", async () => {
    installFetch(() => driveItem());
    const files = new Files({ adapter: onedrive(baseOpts) });

    const token: ResumableUploadSession = {
      itemPath: "doc.bin",
      provider: "onedrive",
      uploadUrl: "https://attacker.example/session/doc.bin",
    };

    await expect(
      files.upload("doc.bin", new Uint8Array(CHUNK + 5), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
      })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/not trusted/u),
    });
  });

  test("an empty body takes the simple PUT and drops the unused session", async () => {
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      return new Response(null, { status: 204 });
    });
    const files = new Files({ adapter: onedrive(baseOpts) });

    const result = await files.upload("empty.txt", "", {
      contentType: "text/plain",
      control: new UploadControl(),
    });

    expect(result.size).toBe(0);
    expect(dispatchPut).toHaveBeenCalledTimes(1);
    expect(dispatchPut.mock.calls[0]?.[0]).toBe(
      "/me/drive/root:/empty.txt:/content"
    );
    expect(dispatchPut.mock.calls[0]?.[2]).toEqual({
      "Content-Type": "text/plain",
    });
    // No Content-Range PUT against the session — only its DELETE.
    expect(methods).toEqual(["DELETE"]);
  });

  test("an empty body still completes when dropping the session fails", async () => {
    const original = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = original;
    };

    globalThis.fetch = (() =>
      Promise.reject(new Error("network down"))) as unknown as typeof fetch;
    const driver = onedrive(baseOpts).resumableUpload("empty.bin", {});
    await driver.begin({ contentType: "", total: 0 });
    await driver.uploadAt({
      data: new Uint8Array(),
      isLast: true,
      offset: 0,
      total: 0,
    });
    const result = await driver.complete([]);
    expect(result.key).toBe("empty.bin");
    expect(dispatchPut.mock.calls[0]?.[2]).toEqual({});
  });

  test("abort discards the session via DELETE", async () => {
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      if (init.method === "DELETE") {
        return new Response(null, { status: 204 });
      }

      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      return range.startsWith(`bytes 0-${CHUNK - 1}`)
        ? new Response(null, { status: 202 })
        : driveItem();
    });
    const files = new Files({ adapter: onedrive(baseOpts) });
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

  test.each([
    [403, "Unauthorized"],
    [500, "Provider"],
  ] as const)(
    "abortUpload rejects a refused session cancel (%p → %s)",
    async (status, code) => {
      installFetch(() => new Response(null, { status }));
      const files = new Files({ adapter: onedrive(baseOpts) });
      await expect(
        files.abortUpload(
          "doc.bin",
          {
            itemPath: "doc.bin",
            provider: "onedrive",
            uploadUrl: "https://sn3302.up.1drv.com/up/session/doc",
          },
          { retries: 0 }
        )
      ).rejects.toMatchObject({
        code,
        message: expect.stringContaining("upload session cancel failed"),
      });
    }
  );

  test("abortUpload resolves when the session is already gone (404)", async () => {
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      return new Response(null, { status: 404 });
    });
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.abortUpload("doc.bin", {
        itemPath: "doc.bin",
        provider: "onedrive",
        uploadUrl: "https://sn3302.up.1drv.com/up/session/doc",
      })
    ).resolves.toBeUndefined();
    expect(methods).toEqual(["DELETE"]);
  });

  test("metadata is rejected", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("m.bin", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
  });

  test("cacheControl is rejected", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("c.bin", "data", {
        cacheControl: "public",
        control: new UploadControl(),
      })
    ).rejects.toThrow(/cacheControl/u);
  });

  test("a session response missing uploadUrl throws", async () => {
    dispatchPost.mockImplementationOnce(() => Promise.resolve({}));
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("x.bin", "data", { control: new UploadControl() })
    ).rejects.toThrow(/uploadUrl/u);
  });

  test("a failed chunk PUT throws", async () => {
    installFetch(() => new Response("nope", { status: 500 }));
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("x.bin", "hi", { control: new UploadControl(), retries: 0 })
    ).rejects.toThrow(/chunk failed/u);
  });

  test("a failed chunk PUT with an unreadable body falls back to the status text", async () => {
    const original = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = original;
    };

    globalThis.fetch = (() =>
      Promise.resolve({
        ok: false,
        status: 507,
        statusText: "Insufficient Storage",
        text: () => Promise.reject(new Error("chunk body errored")),
      })) as unknown as typeof fetch;
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("x.bin", "hi", { control: new UploadControl(), retries: 0 })
    ).rejects.toMatchObject({
      code: "Provider",
      message:
        "onedrive: upload session chunk failed (507): Insufficient Storage",
    });
  });

  test("a failed resume status check throws", async () => {
    installFetch(() => new Response(null, { status: 410 }));
    const files = new Files({ adapter: onedrive(baseOpts) });

    const token: ResumableUploadSession = {
      itemPath: "x.bin",
      provider: "onedrive",
      uploadUrl: "https://sn3302.up.1drv.com/up/session/x.bin",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(CHUNK + 5), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
        retries: 0,
      })
    ).rejects.toThrow(/status check failed/u);
  });

  test("resuming a session that already has every byte throws (no drive item)", async () => {
    installFetch((_url, init) => {
      if (init.method === "GET") {
        // Server reports the whole body is already received, so no chunk is
        // sent and the session was never finalized into a drive item.
        return Response.json({ nextExpectedRanges: [`${CHUNK + 5}-`] });
      }

      return driveItem();
    });
    const files = new Files({ adapter: onedrive(baseOpts) });

    const token: ResumableUploadSession = {
      itemPath: "x.bin",
      provider: "onedrive",
      uploadUrl: "https://sn3302.up.1drv.com/up/session/x.bin",
    };

    await expect(
      files.upload("x.bin", new Uint8Array(CHUNK + 5), {
        control: UploadControl.from(token),
        multipart: { partSize: CHUNK },
      })
    ).rejects.toThrow(/without returning a drive item/u);
  });

  test("resuming a non-onedrive token throws", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });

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

  test("resuming a mismatched item path throws", async () => {
    const files = new Files({ adapter: onedrive(baseOpts) });

    const token: ResumableUploadSession = {
      itemPath: "other.bin",
      provider: "onedrive",
      uploadUrl: "https://sn3302.up.1drv.com/up/session/other.bin",
    };

    await expect(
      files.upload("x.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/item path/u),
    });
  });

  const adoptedDriver = () => {
    const driver = onedrive(baseOpts).resumableUpload("doc.bin", {
      multipart: { partSize: CHUNK },
    });

    driver.adopt({
      itemPath: "doc.bin",
      provider: "onedrive",
      uploadUrl: "https://sn3302.up.1drv.com/up/session/doc.bin",
    });

    return driver;
  };

  test("resuming an expired session is NotFound, not a retryable Provider", async () => {
    installFetch(() => new Response(null, { status: 404 }));
    await expect(adoptedDriver().probe()).rejects.toMatchObject({
      code: "NotFound",
      message: "onedrive: resume status check failed (404)",
      permanent: true,
    });
  });

  test("a chunk PUT the session refuses is Unauthorized, not a retryable Provider", async () => {
    installFetch(() => new Response("denied", { status: 403 }));
    await expect(
      adoptedDriver().uploadAt({
        data: new Uint8Array(CHUNK),
        isLast: false,
        offset: 0,
        total: CHUNK + 5,
      })
    ).rejects.toMatchObject({
      code: "Unauthorized",
      message: "onedrive: upload session chunk failed (403): denied",
      permanent: true,
    });
  });

  test("a plain session upload classifies a refused chunk PUT too", async () => {
    installFetch(() => new Response("gone", { status: 404 }));
    const files = new Files({ adapter: onedrive(baseOpts) });
    await expect(
      files.upload("doc.bin", "hello", { multipart: true })
    ).rejects.toMatchObject({
      code: "NotFound",
      message: "onedrive: upload session chunk failed (404): gone",
    });
  });

  test("a retried fragment Graph already holds (416) moves on from the session's next expected range", async () => {
    // The first PUT landed but its reply was lost; Graph refuses the re-send
    // with 416 and the session status says where it really is.
    const methods: string[] = [];
    installFetch((_url, init) => {
      methods.push(init.method ?? "GET");

      return init.method === "GET"
        ? Response.json({ nextExpectedRanges: [`${CHUNK}-`] })
        : new Response("fragment overlap", { status: 416 });
    });
    await expect(
      adoptedDriver().uploadAt({
        data: new Uint8Array(CHUNK),
        isLast: false,
        offset: 0,
        total: CHUNK + 5,
      })
    ).resolves.toEqual({ nextOffset: CHUNK });
    expect(methods).toEqual(["PUT", "GET"]);
  });

  test("a 416 with the session no further along still fails the chunk", async () => {
    installFetch((_url, init) =>
      init.method === "GET"
        ? Response.json({ nextExpectedRanges: ["0-"] })
        : new Response("bad range", { status: 416 })
    );
    await expect(
      adoptedDriver().uploadAt({
        data: new Uint8Array(CHUNK),
        isLast: false,
        offset: 0,
        total: CHUNK + 5,
      })
    ).rejects.toMatchObject({
      code: "Provider",
      message: "onedrive: upload session chunk failed (416): bad range",
    });
  });
});
