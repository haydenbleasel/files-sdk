import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type PocketBaseClient from "pocketbase";

import { Files, FilesError } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { unrangedResponse } from "./unranged-response.js";

const lastArgOf = (m: { mock: { calls: unknown[][] } }, index: number) =>
  m.mock.calls.at(-1)?.[index] as { signal?: AbortSignal } | undefined;

const requestKeyOf = (m: { mock: { calls: unknown[][] } }, index: number) =>
  (m.mock.calls.at(-1)?.[index] as { requestKey?: unknown } | undefined)
    ?.requestKey;

interface StoredEntry {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  recordId: string;
  updated: string;
}

const COLLECTION_ID = "col-files";
const COLLECTION_NAME = "files";

// Backing store mirrors a single PocketBase collection. Key = the
// user-supplied `key` field; value = the simulated record + file body.
const backing = new Map<string, StoredEntry>();
let recordCounter = 0;

const nextRecordId = (): string => {
  recordCounter += 1;

  return `rec-${recordCounter}`;
};

class FakeClientResponseError extends Error {
  override readonly name = "FakeClientResponseError";
  url = "";
  status: number;
  response: Record<string, unknown>;
  isAbort = false;
  originalError: unknown = null;
  constructor({
    status,
    message,
    response,
  }: {
    status: number;
    message?: string;
    response?: Record<string, unknown>;
  }) {
    super(message ?? "ClientResponseError");
    this.status = status;
    this.response = response ?? {};
  }
}

const makeRecord = (
  key: string,
  entry: StoredEntry
): Record<string, unknown> => ({
  collectionId: COLLECTION_ID,
  collectionName: COLLECTION_NAME,
  created: "2024-01-01T00:00:00.000Z",
  file: entry.filename,
  id: entry.recordId,
  key,
  updated: entry.updated,
});

interface SimpleFilter {
  field: string;
  op: "=" | "~";
  value: string;
}

const parseFilter = (filter: string): SimpleFilter | undefined => {
  // The adapter only emits two shapes via `pb.filter`:
  //   key = 'value'
  //   key ~ 'prefix%'
  const m = /^(?<field>\w+)\s*(?<op>[=~])\s*'(?<value>(?:[^'\\]|\\.)*)'$/u.exec(
    filter
  );

  if (!m) {
    return;
  }

  const [, field, op, raw] = m;

  if (!field || !op || raw === undefined) {
    return;
  }

  const value = raw.replaceAll(/\\(?<ch>.)/gu, "$1");

  return { field, op: op as "=" | "~", value };
};

const findRecord = (key: string): StoredEntry | undefined => backing.get(key);

const getFirstListItemMock = mock((filter: string) => {
  const parsed = parseFilter(filter);

  if (!parsed || parsed.op !== "=") {
    return Promise.reject(
      new FakeClientResponseError({ message: "bad filter", status: 400 })
    );
  }

  const entry = findRecord(parsed.value);

  if (!entry) {
    return Promise.reject(
      new FakeClientResponseError({ message: "not found", status: 404 })
    );
  }

  return Promise.resolve(makeRecord(parsed.value, entry));
});

const getListMock = mock(
  (
    page: number,
    perPage: number,
    opts?: { filter?: string; sort?: string }
  ) => {
    let keys = [...backing.keys()];

    if (opts?.filter) {
      const parsed = parseFilter(opts.filter);

      if (parsed?.op === "~") {
        // SQLite LIKE, as PocketBase runs `~` when the value already holds a
        // `%`: `%` / `_` are wildcards and ASCII matches case-insensitively.
        const pattern = new RegExp(
          `^${[...parsed.value]
            .map((ch) => {
              if (ch === "%") {
                return ".*";
              }

              return ch === "_" ? "." : RegExp.escape(ch);
            })
            .join("")}$`,
          "iu"
        );

        keys = keys.filter((k) => pattern.test(k));
      } else if (parsed?.op === "=") {
        keys = keys.filter((k) => k === parsed.value);
      }
    }

    keys.sort();
    const totalItems = keys.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / perPage));
    const start = (page - 1) * perPage;

    const items = keys.slice(start, start + perPage).map((k) => {
      const entry = backing.get(k);

      if (!entry) {
        throw new Error("inconsistent backing store");
      }

      return makeRecord(k, entry);
    });

    return Promise.resolve({ items, page, perPage, totalItems, totalPages });
  }
);

const createMock = mock(async (formData: FormData) => {
  // Find the non-"file" string field; that's the user-configured keyField.
  let key: string | undefined;

  for (const [name, value] of formData.entries()) {
    if (name === "file") {
      continue;
    }

    if (typeof value === "string") {
      key = value;
      break;
    }
  }

  const fileBlob = formData.get("file");

  if (typeof key !== "string") {
    throw new FakeClientResponseError({
      message: "missing key field",
      status: 400,
    });
  }

  if (backing.has(key)) {
    throw new FakeClientResponseError({
      message: "duplicate key",
      status: 409,
    });
  }

  if (!(fileBlob instanceof Blob)) {
    throw new FakeClientResponseError({
      message: "missing file field",
      status: 400,
    });
  }

  const bytes = new Uint8Array(await fileBlob.arrayBuffer());

  const filename =
    fileBlob instanceof File ? fileBlob.name : `${key.split("/").pop()}`;

  const entry: StoredEntry = {
    bytes,
    contentType: fileBlob.type || "application/octet-stream",
    filename,
    recordId: nextRecordId(),
    updated: "2024-01-02T03:04:05.000Z",
  };

  backing.set(key, entry);

  return makeRecord(key, entry);
});

const updateMock = mock(async (id: string, formData: FormData) => {
  // Find by record id
  for (const [key, entry] of backing.entries()) {
    if (entry.recordId !== id) {
      continue;
    }

    const fileBlob = formData.get("file");

    if (fileBlob instanceof Blob) {
      // eslint-disable-next-line no-await-in-loop -- scans backing entries for the matching record and returns on first hit
      const bytes = new Uint8Array(await fileBlob.arrayBuffer());

      const filename =
        fileBlob instanceof File ? fileBlob.name : entry.filename;

      const updated: StoredEntry = {
        bytes,
        contentType: fileBlob.type || "application/octet-stream",
        filename,
        recordId: entry.recordId,
        updated: "2024-01-03T03:04:05.000Z",
      };

      backing.set(key, updated);

      return makeRecord(key, updated);
    }

    return makeRecord(key, entry);
  }

  throw new FakeClientResponseError({ message: "not found", status: 404 });
});

const deleteMock = mock((id: string) => {
  for (const [key, entry] of backing.entries()) {
    if (entry.recordId === id) {
      backing.delete(key);

      return Promise.resolve(true);
    }
  }

  return Promise.reject(
    new FakeClientResponseError({ message: "not found", status: 404 })
  );
});

const authWithPasswordMock = mock((_email: string, _password: string) =>
  Promise.resolve({
    record: { id: "su-1" },
    token: "mock-admin-token",
  })
);

const getTokenMock = mock(() => Promise.resolve("mock-file-token"));

const getURLMock = mock(
  (
    record: { collectionId?: string; collectionName?: string; id?: string },
    filename: string,
    queryParams?: Record<string, string | number | boolean>
  ) => {
    let url = `http://pb.test/api/files/${record.collectionId ?? record.collectionName ?? ""}/${record.id ?? ""}/${filename}`;

    if (queryParams) {
      const search = new URLSearchParams();

      for (const [k, v] of Object.entries(queryParams)) {
        search.set(k, String(v));
      }

      const qs = search.toString();

      if (qs) {
        url += `?${qs}`;
      }
    }

    return url;
  }
);

const filterMock = mock((template: string, params: Record<string, string>) =>
  template.replaceAll(/\{:(?<name>\w+)\}/gu, (_, name: string) => {
    const v = params[name] ?? "";

    return `'${v.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;
  })
);

// `FakeClientResponseError` above must extend Error for `instanceof` checks;
// FakePocketBase must be `new`-able because the adapter calls
// `new PocketBaseClient(url)`. Both classes are genuinely required.
// oxlint-disable-next-line max-classes-per-file
class FakePocketBase {
  baseURL: string;
  authStore: {
    token: string;
    isValid: boolean;
    save: (token: string, model: unknown) => void;
    clear: () => void;
  };
  files: {
    getURL: typeof getURLMock;
    getToken: typeof getTokenMock;
  };
  // Arrow-function fields rather than class methods so they capture the
  // module-level mocks via closure without triggering `class-methods-use-this`.
  filter: (template: string, params: Record<string, string>) => string;
  collection: (name: string) => {
    authWithPassword: typeof authWithPasswordMock;
    create: typeof createMock;
    delete: typeof deleteMock;
    getFirstListItem: typeof getFirstListItemMock;
    getList: typeof getListMock;
    update: typeof updateMock;
  };
  constructor(baseURL = "http://pb.test") {
    this.baseURL = baseURL;
    let token = "";
    let valid = false;
    this.authStore = {
      clear: () => {
        token = "";
        valid = false;
      },
      get isValid() {
        return valid;
      },
      save: (t: string) => {
        token = t;
        valid = Boolean(t);
      },
      get token() {
        return token;
      },
    };
    this.files = { getToken: getTokenMock, getURL: getURLMock };
    this.filter = (template, params) => filterMock(template, params);

    // Like the real SDK, a successful password auth saves the token into the
    // client's auth store.
    const authWithPassword = (async (email: string, password: string) => {
      const result = await authWithPasswordMock(email, password);
      this.authStore.save(result.token, result.record);

      return result;
    }) as typeof authWithPasswordMock;

    this.collection = (_name) => ({
      authWithPassword,
      create: createMock,
      delete: deleteMock,
      getFirstListItem: getFirstListItemMock,
      getList: getListMock,
      update: updateMock,
    });
  }
}

mock.module("pocketbase", () => ({
  ClientResponseError: FakeClientResponseError,
  default: FakePocketBase,
}));

// Stub global fetch — adapter calls fetch(url) for file downloads.
const fetchMock = mock((url: string | URL | Request) => {
  const urlStr = typeof url === "string" ? url : url.toString();

  // Parse /api/files/<collectionId>/<recordId>/<filename>(?token=...)
  const m =
    /\/api\/files\/[^/]+\/(?<collection>[^/]+)\/(?<filename>[^?]+)/u.exec(
      urlStr
    );

  if (!m) {
    return Promise.resolve(new Response("not found", { status: 404 }));
  }

  const [, recordId] = m;

  for (const entry of backing.values()) {
    if (entry.recordId === recordId) {
      return Promise.resolve(
        new Response(entry.bytes as BodyInit, {
          headers: { "Content-Type": entry.contentType },
          status: 200,
        })
      );
    }
  }

  return Promise.resolve(new Response("not found", { status: 404 }));
});

const { pocketbase, mapPocketBaseError } =
  await import("../src/pocketbase/index.js");

const originalFetch = globalThis.fetch;

beforeEach(() => {
  backing.clear();
  recordCounter = 0;
  getFirstListItemMock.mockClear();
  getListMock.mockClear();
  createMock.mockClear();
  updateMock.mockClear();
  deleteMock.mockClear();
  authWithPasswordMock.mockClear();
  getTokenMock.mockClear();
  getURLMock.mockClear();
  filterMock.mockClear();
  fetchMock.mockClear();
  globalThis.fetch = fetchMock as unknown as typeof fetch;
  delete process.env.POCKETBASE_URL;
  delete process.env.POCKETBASE_ADMIN_EMAIL;
  delete process.env.POCKETBASE_ADMIN_PASSWORD;
  delete process.env.POCKETBASE_AUTH_TOKEN;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

const makeFiles = () =>
  new Files({
    adapter: pocketbase({ collection: "files", url: "http://pb.test" }),
  });

// The real SDK, through its CommonJS entry: `mock.module` above replaces
// only the default one.
const realClient = async () => {
  const { default: RealPocketBase } = await import("pocketbase/cjs");
  const seen: (AbortSignal | undefined)[] = [];
  globalThis.fetch = ((_url: string, init?: RequestInit) => {
    seen.push(init?.signal ?? undefined);

    // oxlint-disable-next-line promise/avoid-new -- a delayed, abortable response
    return new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(
        () =>
          resolve(
            Response.json({
              items: [],
              page: 1,
              perPage: 30,
              totalItems: 0,
              totalPages: 1,
            })
          ),
        5
      );

      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(new DOMException("aborted", "AbortError"));
      });
    });
  }) as typeof fetch;

  // The same client class as the default entry; the two builds just
  // carry separate declarations.
  const client = new RealPocketBase(
    "http://pb.test"
  ) as unknown as PocketBaseClient;

  return { adapter: pocketbase({ client, collection: "files" }), seen };
};

describe("pocketbase adapter", () => {
  test("missing collection throws at construction", () => {
    expect(() => pocketbase({ collection: "", url: "http://pb.test" })).toThrow(
      /collection/u
    );
  });

  test("missing url and no client throws at construction", () => {
    expect(() => pocketbase({ collection: "files" })).toThrow(/url/u);
    expect(() => pocketbase({ collection: "files" })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("constructs from env fallbacks", () => {
    process.env.POCKETBASE_URL = "http://pb.test";
    const adapter = pocketbase({ collection: "files" });
    expect(adapter.name).toBe("pocketbase");
    expect(adapter.collection).toBe("files");
  });

  test("accepts an existing client without instantiating a new one", () => {
    const client = new FakePocketBase("http://pb.test");

    const adapter = pocketbase({
      client: client as unknown as Parameters<typeof pocketbase>[0]["client"],
      collection: "files",
    });

    expect(adapter.raw as unknown as FakePocketBase).toBe(client);
  });

  test("upload creates a new record with key and file fields", async () => {
    const files = new Files({
      adapter: pocketbase({ collection: "files", url: "http://pb.test" }),
    });

    const result = await files.upload("docs/a.txt", "hello", {
      contentType: "text/plain",
    });

    expect(result.key).toBe("docs/a.txt");
    expect(result.size).toBe(5);
    expect(result.contentType).toBe("text/plain");
    expect(createMock).toHaveBeenCalledTimes(1);
    const [createCall] = createMock.mock.calls;

    if (!createCall) {
      throw new Error("expected create to have been called");
    }

    const formData = createCall[0] as FormData;
    expect(formData.get("key")).toBe("docs/a.txt");
    const blob = formData.get("file");
    expect(blob).toBeInstanceOf(Blob);
  });

  test("upload of an existing key issues an update instead of a create", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    createMock.mockClear();
    await adapter.upload("a.txt", "world");
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
    const entry = backing.get("a.txt");

    if (!entry) {
      throw new Error("expected entry");
    }

    expect(new TextDecoder().decode(entry.bytes)).toBe("world");
  });

  test("upload rejects cacheControl", async () => {
    // Gated centrally by the Files wrapper (the adapter advertises neither
    // the `metadata` nor the `cacheControl` capability).
    const files = new Files({
      adapter: pocketbase({ collection: "files", url: "http://pb.test" }),
    });

    await expect(
      files.upload("a.txt", "hello", { cacheControl: "max-age=60" })
    ).rejects.toThrow(/cacheControl.*not supported/u);
  });

  test("upload rejects non-empty metadata", async () => {
    const files = new Files({
      adapter: pocketbase({ collection: "files", url: "http://pb.test" }),
    });

    await expect(
      files.upload("a.txt", "hello", { metadata: { author: "me" } })
    ).rejects.toThrow(/metadata.*not supported/u);
  });

  test("download fetches the file body via the file URL", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello", { contentType: "text/plain" });
    const file = await adapter.download("a.txt");
    expect(await file.text()).toBe("hello");
    expect(file.size).toBe(5);
    // The record has no content type; the file response's header does.
    expect(file.type).toStartWith("text/plain");
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("download falls back to octet-stream without a response content type", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.bin", "hello");
    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(new TextEncoder().encode("hello") as BodyInit, {
          status: 200,
        })
      )) as unknown as typeof fetch;
    const file = await adapter.download("a.bin");
    expect(file.type).toBe("application/octet-stream");
  });

  test("download forwards a Range header and reports the slice length", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "0123456789", { contentType: "text/plain" });
    let seenRange: string | null | undefined;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenRange = new Headers(init?.headers).get("range");

      return Promise.resolve(
        new Response("234", {
          headers: { "Content-Type": "text/plain" },
          status: 206,
        })
      );
    }) as unknown as typeof fetch;

    const file = await adapter.download("a.txt", {
      range: { end: 4, start: 2 },
    });

    expect(seenRange).toBe("bytes=2-4");
    expect(await file.text()).toBe("234");
    expect(file.size).toBe(3);
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "0123456789");
    const { response, state } = unrangedResponse();
    globalThis.fetch = (() =>
      Promise.resolve(response)) as unknown as typeof fetch;

    await expect(
      adapter.download("a.txt", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
    expect(state.cancelled).toBe(true);
  });

  test("download includes a file token when auth store is valid", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "user-token";

    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    fetchMock.mockClear();
    getTokenMock.mockClear();
    await adapter.download("a.txt");
    expect(getTokenMock).toHaveBeenCalledTimes(1);
    const [fetchCall] = fetchMock.mock.calls;

    if (!fetchCall) {
      throw new Error("expected fetch to have been called");
    }

    expect(String(fetchCall[0])).toContain("token=mock-file-token");
  });

  test("download falls back to unsigned URL when token issuance fails", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "user-token";

    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    getTokenMock.mockImplementationOnce(() =>
      Promise.reject(new Error("nope"))
    );
    const file = await adapter.download("a.txt");
    expect(await file.text()).toBe("hello");
  });

  test("head returns metadata only, without fetching the body", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    fetchMock.mockClear();
    const info = await adapter.head("a.txt");
    expect(info.key).toBe("a.txt");
    expect(info.contentType).toBe("application/octet-stream");
    expect(info.size).toBe(0);
    expect(info).not.toHaveProperty("text");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  test("exists returns true for present keys and false for missing keys", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await expect(adapter.exists("a.txt")).resolves.toBe(true);
    await expect(adapter.exists("missing.txt")).resolves.toBe(false);
  });

  test("delete removes the underlying record", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await adapter.delete("a.txt");
    expect(backing.has("a.txt")).toBe(false);
    expect(deleteMock).toHaveBeenCalledTimes(1);
  });

  test("delete is idempotent on missing keys", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await expect(adapter.delete("missing.txt")).resolves.toBeUndefined();
  });

  test("copy creates a new record with the same file body", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await adapter.copy("a.txt", "b.txt");
    expect(backing.has("b.txt")).toBe(true);
    const copied = backing.get("b.txt");

    if (!copied) {
      throw new Error("expected copy");
    }

    expect(new TextDecoder().decode(copied.bytes)).toBe("hello");
  });

  test("copy onto an existing key replaces its file, like upload", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await adapter.upload("b.txt", "old");
    const target = backing.get("b.txt");
    createMock.mockClear();
    await adapter.copy("a.txt", "b.txt");
    // The key field is unique-indexed: a second create() would be refused,
    // so the destination's record is updated in place instead.
    expect(createMock).not.toHaveBeenCalled();
    expect(updateMock).toHaveBeenCalledTimes(1);
    const copied = backing.get("b.txt");
    expect(copied?.recordId).toBe(target?.recordId);
    expect(new TextDecoder().decode(copied?.bytes)).toBe("hello");
  });

  test("copy onto itself rewrites the same record", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await adapter.copy("a.txt", "a.txt");
    const entry = backing.get("a.txt");
    expect(new TextDecoder().decode(entry?.bytes)).toBe("hello");
  });

  test("list with no prefix returns all items sorted by key", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("b.txt", "b");
    await adapter.upload("a.txt", "a");
    await adapter.upload("c.txt", "c");
    const result = await adapter.list();
    expect(result.items.map((i) => i.key)).toEqual(["a.txt", "b.txt", "c.txt"]);
  });

  test("list with prefix filters via the configured key field", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("docs/a.txt", "a");
    await adapter.upload("docs/b.txt", "b");
    await adapter.upload("other.txt", "x");
    const result = await adapter.list({ prefix: "docs/" });
    expect(result.items.map((i) => i.key)).toEqual([
      "docs/a.txt",
      "docs/b.txt",
    ]);
  });

  test("list treats LIKE wildcards in the prefix literally", async () => {
    // PocketBase evaluates `~` as SQL LIKE: `_` matches any character and
    // ASCII letters match case-insensitively, so the server returns a
    // superset that the adapter narrows.
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("A_1.txt", "1");
    await adapter.upload("Ab2.txt", "2");
    await adapter.upload("a_3.txt", "3");
    await adapter.upload("50%/x.txt", "4");
    await adapter.upload("50off/y.txt", "5");
    const underscored = await adapter.list({ prefix: "A_" });
    expect(underscored.items.map((i) => i.key)).toEqual(["A_1.txt"]);
    const percent = await adapter.list({ prefix: "50%/" });
    expect(percent.items.map((i) => i.key)).toEqual(["50%/x.txt"]);
  });

  test("list paginates via cursor when more pages exist", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    for (let i = 0; i < 5; i += 1) {
      // eslint-disable-next-line no-await-in-loop -- seeds records in insertion order for the position-based cursor assertions
      await adapter.upload(`f-${i}.txt`, String(i));
    }

    const page1 = await adapter.list({ limit: 2 });
    expect(page1.items).toHaveLength(2);
    expect(page1.cursor).toBe("2");
    const page2 = await adapter.list({ cursor: page1.cursor, limit: 2 });
    expect(page2.items).toHaveLength(2);
    expect(page2.cursor).toBe("3");
    const page3 = await adapter.list({ cursor: page2.cursor, limit: 2 });
    expect(page3.items).toHaveLength(1);
    expect(page3.cursor).toBeUndefined();
  });

  test("url returns the PocketBase file URL when publicBaseUrl is unset", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    const url = await adapter.url("a.txt");
    expect(url).toContain("/api/files/");
    expect(url).toContain("/a.txt");
  });

  test("url returns publicBaseUrl-joined URL when configured", async () => {
    const adapter = pocketbase({
      collection: "files",
      publicBaseUrl: "https://cdn.example.com",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
  });

  test("url with publicBaseUrl refuses an explicit expiresIn through Files", async () => {
    const files = new Files({
      adapter: pocketbase({
        collection: "files",
        publicBaseUrl: "https://cdn.example.com",
        url: "http://pb.test",
      }),
    });

    expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    await expect(files.url("a.txt", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("expiresIn"),
    });
  });

  test("url with publicBaseUrl encodes per segment so nested keys keep their slashes", async () => {
    const adapter = pocketbase({
      collection: "files",
      publicBaseUrl: "https://cdn.example.com",
      url: "http://pb.test",
    });

    expect(await adapter.url("docs/2024/a b.txt")).toBe(
      "https://cdn.example.com/docs/2024/a%20b.txt"
    );
  });

  test("url throws when responseContentDisposition is requested", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await expect(
      adapter.url("a.txt", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(
        /responseContentDisposition.*not supported/u
      ),
    });
    await expectDispositionRefusal(
      adapter.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("capabilities declare provider-expiry token URLs and no signed upload", () => {
    const { capabilities } = new Files({
      adapter: pocketbase({ collection: "files", url: "http://pb.test" }),
    });

    expect(capabilities).toMatchObject({
      cacheControl: false,
      delimiter: false,
      metadata: false,
      publicUrl: false,
      rangeRead: true,
      serverSideCopy: false,
      signedUpload: { contentType: false, maxSize: false, supported: false },
      signedUrl: { disposition: false, expiry: "provider", supported: true },
      uploadProgress: false,
    });

    // A publicBaseUrl hands out permanent, unsigned links instead.
    const pub = new Files({
      adapter: pocketbase({
        collection: "files",
        publicBaseUrl: "https://cdn.test",
        url: "http://pb.test",
      }),
    });

    expect(pub.capabilities.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    expect(pub.capabilities.publicUrl).toBe(true);
  });

  test("signedUploadUrl is not supported", async () => {
    const adapter = pocketbase({
      collection: "files",
      url: "http://pb.test",
    });

    await expect(
      adapter.signedUploadUrl("a.txt", { expiresIn: 60 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/signedUploadUrl is not supported/u),
    });
  });

  test("admin auth runs once on first authenticated call", async () => {
    const adapter = pocketbase({
      adminEmail: "admin@test",
      adminPassword: "pw",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    await adapter.upload("b.txt", "world");
    expect(authWithPasswordMock).toHaveBeenCalledTimes(1);
    expect(authWithPasswordMock).toHaveBeenCalledWith("admin@test", "pw");
  });

  test("concurrent first calls share one admin login", async () => {
    const adapter = pocketbase({
      adminEmail: "admin@test",
      adminPassword: "pw",
      collection: "files",
      url: "http://pb.test",
    });

    await Promise.all([
      adapter.upload("a.txt", "hello"),
      adapter.upload("b.txt", "world"),
    ]);
    expect(authWithPasswordMock).toHaveBeenCalledTimes(1);
  });

  test("admin auth re-runs once the superuser token expires", async () => {
    // A memoized resolved promise would skip the login forever after the
    // token expires, leaving every later call unauthenticated.
    const adapter = pocketbase({
      adminEmail: "admin@test",
      adminPassword: "pw",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(adapter.raw.authStore.isValid).toBe(true);
    // Expiry: the store now reports the token invalid.
    adapter.raw.authStore.clear();
    await adapter.upload("b.txt", "world");
    expect(authWithPasswordMock).toHaveBeenCalledTimes(2);
    expect(adapter.raw.authStore.isValid).toBe(true);
  });

  test("explicit authToken wins over admin email/password", async () => {
    const adapter = pocketbase({
      adminEmail: "admin@test",
      adminPassword: "pw",
      authToken: "preissued",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(authWithPasswordMock).not.toHaveBeenCalled();
  });

  test("admin credentials passed as options win over POCKETBASE_AUTH_TOKEN", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "stale-env-token";

    const adapter = pocketbase({
      adminEmail: "admin@test",
      adminPassword: "pw",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(authWithPasswordMock).toHaveBeenCalledWith("admin@test", "pw");
    expect(adapter.raw.authStore.token).not.toBe("stale-env-token");
  });

  test("one admin credential as an option, completed from the env, still beats the env token", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "stale-env-token";
    process.env.POCKETBASE_ADMIN_PASSWORD = "env-pw";

    const adapter = pocketbase({
      adminEmail: "admin@test",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(authWithPasswordMock).toHaveBeenCalledWith("admin@test", "env-pw");
  });

  test("POCKETBASE_AUTH_TOKEN still wins over admin credentials from the env", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "env-token";
    process.env.POCKETBASE_ADMIN_EMAIL = "admin@test";
    process.env.POCKETBASE_ADMIN_PASSWORD = "pw";
    const adapter = pocketbase({ collection: "files", url: "http://pb.test" });
    await adapter.upload("a.txt", "hello");
    expect(authWithPasswordMock).not.toHaveBeenCalled();
    expect(adapter.raw.authStore.token).toBe("env-token");
  });

  test("POCKETBASE_AUTH_TOKEN is used when an option names only half an admin pair", async () => {
    process.env.POCKETBASE_AUTH_TOKEN = "env-token";

    const adapter = pocketbase({
      adminEmail: "admin@test",
      collection: "files",
      url: "http://pb.test",
    });

    await adapter.upload("a.txt", "hello");
    expect(authWithPasswordMock).not.toHaveBeenCalled();
    expect(adapter.raw.authStore.token).toBe("env-token");
  });

  test("custom keyField is honored for filters, formdata, and storage", async () => {
    const adapter = pocketbase({
      collection: "files",
      keyField: "path",
      url: "http://pb.test",
    });

    await adapter.upload("docs/a.txt", "hello");
    const [createCall] = createMock.mock.calls;

    if (!createCall) {
      throw new Error("expected create to have been called");
    }

    const formData = createCall[0] as FormData;
    expect(formData.get("path")).toBe("docs/a.txt");
    expect(formData.get("key")).toBeNull();
  });

  describe("error mapping", () => {
    test("404 ClientResponseError maps to NotFound", () => {
      const err = mapPocketBaseError(
        new FakeClientResponseError({ message: "missing", status: 404 })
      );

      expect(err.code).toBe("NotFound");
      expect(err.message).toBe("missing");
    });

    test("403 maps to Unauthorized", () => {
      const err = mapPocketBaseError(
        new FakeClientResponseError({ message: "forbidden", status: 403 })
      );

      expect(err.code).toBe("Unauthorized");
    });

    test("409 maps to Conflict", () => {
      const err = mapPocketBaseError(
        new FakeClientResponseError({ message: "dup", status: 409 })
      );

      expect(err.code).toBe("Conflict");
    });

    test("500 maps to Provider", () => {
      const err = mapPocketBaseError(
        new FakeClientResponseError({ message: "boom", status: 500 })
      );

      expect(err.code).toBe("Provider");
    });

    test("FilesError passthrough is preserved", () => {
      const original = new FilesError("NotFound", "wrapped");
      const err = mapPocketBaseError(original);
      expect(err).toBe(original);
    });

    test("non-ClientResponseError plain Error with status is honored", () => {
      const err = mapPocketBaseError(
        Object.assign(new Error("transport"), { status: 401 })
      );

      expect(err.code).toBe("Unauthorized");
      expect(err.message).toBe("transport");
    });

    test("non-ClientResponseError without status falls through to Provider", () => {
      const err = mapPocketBaseError(new Error("opaque"));
      expect(err.code).toBe("Provider");
      expect(err.message).toBe("opaque");
    });
  });

  describe("error paths and edge cases", () => {
    test("a non-object error maps to Provider", () => {
      expect(mapPocketBaseError("boom").code).toBe("Provider");
      expect(mapPocketBaseError(null).code).toBe("Provider");
    });

    test("copy of a missing key rejects as NotFound", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await expect(adapter.copy("missing.txt", "b.txt")).rejects.toMatchObject({
        code: "NotFound",
      });
      expect(backing.has("b.txt")).toBe(false);
    });

    test("records without an `updated` field report no lastModified", async () => {
      // `updated` is an optional autodate field in PocketBase 0.23+, so a
      // collection may not carry it at all.
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      createMock.mockImplementationOnce((() =>
        Promise.resolve({
          collectionId: COLLECTION_ID,
          collectionName: COLLECTION_NAME,
          file: "a.txt",
          id: "rec-bare",
          key: "a.txt",
        })) as never);
      const uploaded = await adapter.upload("a.txt", "hello");
      expect(uploaded.lastModified).toBeUndefined();

      await adapter.upload("b.txt", "world");
      const entry = backing.get("b.txt");

      if (!entry) {
        throw new Error("expected entry");
      }

      backing.set("b.txt", {
        ...entry,
        updated: undefined as unknown as string,
      });
      const info = await adapter.head("b.txt");
      expect(info.lastModified).toBeUndefined();
      const file = await adapter.download("b.txt");
      expect(file.lastModified).toBeUndefined();
      expect(await file.text()).toBe("world");
    });

    test("upload rejects unsupported Body types", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await expect(
        adapter.upload(
          "a.txt",
          // A symbol is not a supported Body shape.
          Symbol("nope") as unknown as Parameters<typeof adapter.upload>[1]
        )
      ).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/Unsupported body type/u),
      });
    });

    test("download propagates a non-OK fetch as a Provider error", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(new Response("server error", { status: 500 }))
      );
      await expect(adapter.download("a.txt")).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("download propagates a 404 fetch as NotFound", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      fetchMock.mockImplementationOnce(() =>
        Promise.resolve(new Response("missing", { status: 404 }))
      );
      await expect(adapter.download("a.txt")).rejects.toMatchObject({
        code: "NotFound",
      });
    });

    test("download maps a refused file fetch (401/403) to Unauthorized", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");

      for (const status of [401, 403]) {
        fetchMock.mockImplementationOnce(() =>
          Promise.resolve(new Response("denied", { status }))
        );
        // eslint-disable-next-line no-await-in-loop -- one status per iteration
        await expect(adapter.download("a.txt")).rejects.toMatchObject({
          code: "Unauthorized",
          message: expect.stringContaining(`HTTP ${status}`),
        });
      }
    });

    test("download throws a non-retryable Invalid when the record has no file in fileField", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      // Inject a record whose `file` field is empty so filenameOf() throws.
      backing.set("ghost.txt", {
        bytes: new Uint8Array(),
        contentType: "application/octet-stream",
        filename: "",
        recordId: nextRecordId(),
        updated: "2024-01-01T00:00:00.000Z",
      });
      await expect(adapter.download("ghost.txt")).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/has no file in field/u),
        permanent: true,
      });
      await expect(adapter.head("ghost.txt")).rejects.toMatchObject({
        code: "Invalid",
      });
    });

    test("upload rethrows non-NotFound errors from the dedupe probe", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      getFirstListItemMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "boom", status: 500 })
        )
      );
      await expect(adapter.upload("a.txt", "hello")).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("upload wraps create() errors", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      createMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "duplicate", status: 409 })
        )
      );
      await expect(adapter.upload("a.txt", "hello")).rejects.toMatchObject({
        code: "Conflict",
      });
    });

    test("delete rethrows non-NotFound errors", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      deleteMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "forbidden", status: 403 })
        )
      );
      await expect(adapter.delete("a.txt")).rejects.toMatchObject({
        code: "Unauthorized",
      });
    });

    test("head wraps lookup errors", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      getFirstListItemMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "boom", status: 500 })
        )
      );
      await expect(adapter.head("a.txt")).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("list throws on a non-numeric cursor", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await expect(adapter.list({ cursor: "not-a-number" })).rejects.toThrow(
        /invalid list cursor/u
      );
    });

    test("list throws on a negative cursor", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await expect(adapter.list({ cursor: "-1" })).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/invalid list cursor/u),
      });
    });

    test("list wraps underlying getList errors", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      getListMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "boom", status: 500 })
        )
      );
      await expect(adapter.list()).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("url() falls back to unsigned when getToken fails for authenticated client", async () => {
      process.env.POCKETBASE_AUTH_TOKEN = "user-token";

      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      getTokenMock.mockImplementationOnce(() =>
        Promise.reject(new Error("nope"))
      );
      const url = await adapter.url("a.txt");
      expect(url).toContain("/api/files/");
      expect(url).not.toContain("token=");
    });

    test("url() with expiresIn never falls back to a permanent unsigned URL", async () => {
      // No auth: there's no file token to expire, so the request is refused.
      const anonymous = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await anonymous.upload("a.txt", "hello");
      await expect(
        anonymous.url("a.txt", { expiresIn: 60 })
      ).rejects.toMatchObject({ code: "Unsupported" });
      // Authenticated, but the token request fails: that failure surfaces.
      process.env.POCKETBASE_AUTH_TOKEN = "user-token";

      const authed = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      getTokenMock.mockImplementationOnce(() =>
        Promise.reject(new Error("token service down"))
      );
      await expect(
        authed.url("a.txt", { expiresIn: 60 })
      ).rejects.toMatchObject({ code: "Provider" });
      // With a token, the expiring link is minted as usual.
      expect(await authed.url("a.txt", { expiresIn: 60 })).toContain(
        "token=mock-file-token"
      );
    });

    test("url() includes a file token when auth store is valid", async () => {
      process.env.POCKETBASE_AUTH_TOKEN = "user-token";

      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      getTokenMock.mockClear();
      const url = await adapter.url("a.txt");
      expect(getTokenMock).toHaveBeenCalledTimes(1);
      expect(url).toContain("token=mock-file-token");
    });

    test("url() wraps lookup errors", async () => {
      const adapter = pocketbase({
        collection: "files",
        url: "http://pb.test",
      });

      getFirstListItemMock.mockImplementationOnce(() =>
        Promise.reject(
          new FakeClientResponseError({ message: "boom", status: 500 })
        )
      );
      await expect(adapter.url("a.txt")).rejects.toMatchObject({
        code: "Provider",
      });
    });

    test("publicBaseUrl tolerates a trailing slash", async () => {
      const adapter = pocketbase({
        collection: "files",
        publicBaseUrl: "https://cdn.example.com/",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    });

    test("auth promise resets after a failed admin login so a retry can succeed", async () => {
      const adapter = pocketbase({
        adminEmail: "admin@test",
        adminPassword: "pw",
        collection: "files",
        url: "http://pb.test",
      });

      authWithPasswordMock.mockImplementationOnce(() =>
        Promise.reject(new Error("bad password"))
      );
      await expect(adapter.upload("a.txt", "hello")).rejects.toThrow(
        /bad password/u
      );
      // The next call should retry authentication rather than reusing
      // the rejected promise.
      await adapter.upload("b.txt", "world");
      expect(authWithPasswordMock).toHaveBeenCalledTimes(2);
      expect(backing.has("b.txt")).toBe(true);
    });
  });

  describe("SDK auto-cancellation", () => {
    // The PocketBase SDK aborts a pending request when another with the same
    // method + path starts, and swaps the caller's `signal` for its own
    // controller, unless the request passes `requestKey: null`.
    test("every SDK request opts out with requestKey: null", async () => {
      const adapter = pocketbase({
        authToken: "tok",
        collection: "files",
        url: "http://pb.test",
      });

      await adapter.upload("a.txt", "hello");
      expect(requestKeyOf(getFirstListItemMock, 1)).toBeNull();
      expect(requestKeyOf(createMock, 1)).toBeNull();
      await adapter.upload("a.txt", "world");
      expect(requestKeyOf(updateMock, 2)).toBeNull();
      await adapter.download("a.txt");
      expect(requestKeyOf(getTokenMock, 0)).toBeNull();
      getTokenMock.mockClear();
      await adapter.url("a.txt");
      expect(requestKeyOf(getTokenMock, 0)).toBeNull();
      await adapter.list();
      expect(requestKeyOf(getListMock, 2)).toBeNull();
      await adapter.delete("a.txt");
      expect(requestKeyOf(deleteMock, 1)).toBeNull();
    });

    test("concurrent calls on the real SDK don't cancel each other", async () => {
      const { adapter } = await realClient();
      const results = await Promise.all([adapter.list(), adapter.list()]);
      expect(results).toEqual([{ items: [] }, { items: [] }]);
    });

    test("the caller's signal reaches fetch on the real SDK", async () => {
      const { adapter, seen } = await realClient();
      const { signal } = new AbortController();
      await adapter.list({ signal });
      expect(seen.at(-1)).toBe(signal);
    });
  });

  describe("signal forwarding", () => {
    test("upload forwards the signal to create", async () => {
      const { signal } = new AbortController();
      await makeFiles().upload("a.txt", "hello", { signal });
      expect(lastArgOf(createMock, 1)?.signal).toBe(signal);
    });

    test("upload forwards the signal to update on an existing key", async () => {
      const files = makeFiles();
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.upload("a.txt", "world", { signal });
      expect(lastArgOf(updateMock, 2)?.signal).toBe(signal);
    });

    test("download forwards the signal to getFirstListItem and fetch", async () => {
      const files = makeFiles();
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.download("a.txt", { signal });
      expect(lastArgOf(getFirstListItemMock, 1)?.signal).toBe(signal);
      expect(lastArgOf(fetchMock, 1)?.signal).toBe(signal);
    });

    test("head forwards the signal to getFirstListItem", async () => {
      const files = makeFiles();
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.head("a.txt", { signal });
      expect(lastArgOf(getFirstListItemMock, 1)?.signal).toBe(signal);
    });

    test("delete forwards the signal to delete", async () => {
      const files = makeFiles();
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.delete("a.txt", { signal });
      expect(lastArgOf(deleteMock, 1)?.signal).toBe(signal);
    });

    test("copy forwards the signal to create and the download fetch", async () => {
      const files = makeFiles();
      await files.upload("a.txt", "hello");
      const { signal } = new AbortController();
      await files.copy("a.txt", "b.txt", { signal });
      expect(lastArgOf(createMock, 1)?.signal).toBe(signal);
      expect(lastArgOf(fetchMock, 1)?.signal).toBe(signal);
    });

    test("list forwards the signal to getList", async () => {
      const { signal } = new AbortController();
      await makeFiles().list({ signal });
      expect(lastArgOf(getListMock, 2)?.signal).toBe(signal);
    });
  });
});
