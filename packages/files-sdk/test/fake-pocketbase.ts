/**
 * An in-memory PocketBase server holding one collection, behind the slice of
 * the SDK client that `pocketbase()` calls. Its file URLs point at `origin`,
 * which `fetchImpl` answers.
 */
import { parse } from "node:path/posix";

import type PocketBaseClient from "pocketbase";
import { ClientResponseError } from "pocketbase";

import { rangedResponse } from "./ranged-response.js";

export interface StoredEntry {
  bytes: Uint8Array;
  contentType: string;
  filename: string;
  recordId: string;
  updated: string;
}

const COLLECTION_ID = "col-files";
const COLLECTION_NAME = "files";

/** The SDK's own error, as it builds one from a failed response. */
export const pocketBaseError = (
  status: number,
  message: string
): ClientResponseError =>
  new ClientResponseError({ response: { message }, status });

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

const authWithPassword = (_email: string, _password: string) =>
  Promise.resolve({
    record: { id: "su-1" },
    token: "mock-admin-token",
  });

const getToken = () => Promise.resolve("mock-file-token");

const interpolate = (template: string, params: Record<string, string>) =>
  template.replaceAll(/\{:(?<name>\w+)\}/gu, (_, name: string) => {
    const v = params[name] ?? "";

    return `'${v.replaceAll("\\", String.raw`\\`).replaceAll("'", String.raw`\'`)}'`;
  });

export const makeFakePocketBase = (origin = "http://pb.test") => {
  // Backing store mirrors a single PocketBase collection. Key = the
  // user-supplied `key` field; value = the simulated record + file body.
  const backing = new Map<string, StoredEntry>();
  let recordCounter = 0;

  const nextRecordId = (): string => {
    recordCounter += 1;

    return `rec-${recordCounter}`;
  };

  let fileCounter = 0;

  /** PocketBase cleans the name a file is sent with and adds a random part. */
  const storedName = (sent: string): string => {
    fileCounter += 1;

    const { ext, name } = parse(sent);

    return `${name.replaceAll(/\W/gu, "")}_${fileCounter}${ext}`;
  };

  const findRecord = (key: string): StoredEntry | undefined => backing.get(key);

  const getFirstListItem = (filter: string) => {
    const parsed = parseFilter(filter);

    if (!parsed || parsed.op !== "=") {
      return Promise.reject(pocketBaseError(400, "bad filter"));
    }

    const entry = findRecord(parsed.value);

    if (!entry) {
      return Promise.reject(pocketBaseError(404, "not found"));
    }

    return Promise.resolve(makeRecord(parsed.value, entry));
  };

  const getList = (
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
  };

  const create = async (formData: FormData) => {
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
      throw pocketBaseError(400, "missing key field");
    }

    if (backing.has(key)) {
      throw pocketBaseError(409, "duplicate key");
    }

    if (!(fileBlob instanceof Blob)) {
      throw pocketBaseError(400, "missing file field");
    }

    const bytes = new Uint8Array(await fileBlob.arrayBuffer());

    const filename = storedName(
      fileBlob instanceof File ? fileBlob.name : `${key.split("/").pop()}`
    );

    const entry: StoredEntry = {
      bytes,
      contentType: fileBlob.type || "application/octet-stream",
      filename,
      recordId: nextRecordId(),
      updated: "2024-01-02T03:04:05.000Z",
    };

    backing.set(key, entry);

    return makeRecord(key, entry);
  };

  const update = async (id: string, formData: FormData) => {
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
          fileBlob instanceof File ? storedName(fileBlob.name) : entry.filename;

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

    throw pocketBaseError(404, "not found");
  };

  const remove = (id: string) => {
    for (const [key, entry] of backing.entries()) {
      if (entry.recordId === id) {
        backing.delete(key);

        return Promise.resolve(true);
      }
    }

    return Promise.reject(pocketBaseError(404, "not found"));
  };

  const getURL = (
    record: { collectionId?: string; collectionName?: string; id?: string },
    filename: string,
    queryParams?: Record<string, string | number | boolean>
  ) => {
    let url = `${origin}/api/files/${record.collectionId ?? record.collectionName ?? ""}/${record.id ?? ""}/${encodeURIComponent(filename)}`;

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
  };

  const handlers = {
    authWithPassword,
    create,
    delete: remove,
    filter: interpolate,
    getFirstListItem,
    getList,
    getToken,
    getURL,
    update,
  };

  /**
   * A stand-in for the SDK's client class over `api`: the handlers above, or
   * spies around them. A class because the adapter constructs it.
   */
  const clientOver = (api: typeof handlers): typeof PocketBaseClient => {
    class FakePocketBase {
      baseURL: string;
      authStore = {
        clear() {
          this.token = "";
        },
        get isValid(): boolean {
          return this.token !== "";
        },
        save(token: string) {
          this.token = token;
        },
        token: "",
      };
      files = { getToken: api.getToken, getURL: api.getURL };
      filter = api.filter;
      collection = (_name: string) => ({
        // Like the real SDK, a successful login saves its token.
        authWithPassword: async (email: string, password: string) => {
          const result = await api.authWithPassword(email, password);
          this.authStore.save(result.token);

          return result;
        },
        create: api.create,
        delete: api.delete,
        getFirstListItem: api.getFirstListItem,
        getList: api.getList,
        update: api.update,
      });
      constructor(baseURL = origin) {
        this.baseURL = baseURL;
      }
    }

    return FakePocketBase as unknown as typeof PocketBaseClient;
  };

  const fetchImpl = (request: Request): Promise<Response> => {
    const recordId = new URL(request.url).pathname.split("/").at(-2);
    const entry = [...backing.values()].find((it) => it.recordId === recordId);

    return Promise.resolve(
      entry
        ? rangedResponse(request, entry.bytes, entry.contentType)
        : new Response("not found", { status: 404 })
    );
  };

  const reset = (): void => {
    backing.clear();
    recordCounter = 0;
  };

  return {
    backing,
    clientOver,
    fetchImpl,
    handlers,
    nextRecordId,
    reset,
  };
};
