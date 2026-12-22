/**
 * An in-memory Dropbox: the slice of the `Dropbox` SDK client that `dropbox()`
 * calls. Its temporary links point at `origin`, which `fetchImpl` answers.
 */
import { Buffer } from "node:buffer";

import type { Dropbox } from "dropbox";
import { DropboxResponseError } from "dropbox";

import { rangedResponse } from "./ranged-response.js";

interface FakeFile {
  id: string;
  name: string;
  size: number;
  rev: string;
  serverModified: string;
  bytes: Buffer;
}

export const STABLE_MODIFIED = "2024-01-02T03:04:05Z";

const keyFromPath = (path: string): string =>
  path.startsWith("/") ? path.slice(1) : path;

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

export const fileMetadata = (it: FakeFile, key: string) => ({
  client_modified: it.serverModified,
  id: it.id,
  name: it.name,
  path_display: `/${key}`,
  path_lower: `/${key}`.toLowerCase(),
  rev: it.rev,
  server_modified: it.serverModified,
  size: it.size,
});

export const wrapResult = <T>(result: T) => ({
  headers: {},
  result,
  status: 200,
});

export const responseError = (
  status: number,
  errorBody: unknown
): DropboxResponseError<unknown> =>
  new DropboxResponseError(status, {}, errorBody);

export const conflictError = (leaf: "file" | "folder") =>
  responseError(409, {
    error: {
      ".tag": "to",
      to: { ".tag": "conflict", conflict: { ".tag": leaf } },
    },
    error_summary: `to/conflict/${leaf}/`,
  });

const folderMetadataReference = (name: string, pathKey: string) => ({
  ".tag": "folder" as const,
  id: `folder-${name}`,
  name,
  path_display: `/${pathKey}`,
  path_lower: `/${pathKey}`.toLowerCase(),
});

export const makeFakeDropbox = (
  origin = "https://content.dropboxapi.com/tmp"
) => {
  const store = new Map<string, FakeFile>();
  // Upload sessions, and the pages a cut-off listing still owes.
  const sessions = new Map<string, Buffer[]>();
  const pages = new Map<string, unknown[]>();
  let nextId = 0;

  const newId = (): string => {
    nextId += 1;

    return `id:${nextId}`;
  };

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

  const filesUpload = (arg: {
    contents: Buffer;
    path: string;
    mode?: { ".tag": string };
  }) => {
    const key = keyFromPath(arg.path);
    const item = makeFile(key, Buffer.from(arg.contents));
    store.set(key, item);

    return Promise.resolve(wrapResult(fileMetadata(item, key)));
  };

  const filesDownload = (arg: { path: string }) => {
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
  };

  // A key that prefixes stored files is a folder in this fake.
  const isFolderKey = (key: string): boolean =>
    key === "" || [...store.keys()].some((k) => k.startsWith(`${key}/`));

  const filesGetMetadata = (arg: { path: string }) => {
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
  };

  const filesDeleteV2 = (arg: { path: string }) => {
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
          error: {
            ".tag": "path_lookup",
            path_lookup: { ".tag": "not_found" },
          },
          error_summary: "path_lookup/not_found/",
        })
      );
    }

    store.delete(key);

    return Promise.resolve(
      wrapResult({ metadata: fileMetadataReference(it, key) })
    );
  };

  const filesCopyV2 = (arg: { from_path: string; to_path: string }) => {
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
  };

  // Serves `limit` entries and keeps the rest for the cursor it hands out.
  const pageOf = (entries: unknown[], limit = entries.length) => {
    const rest = entries.slice(limit);
    const cursor = `cursor-${pages.size}-${limit}`;
    pages.set(cursor, rest);

    return {
      cursor,
      entries: entries.slice(0, limit),
      has_more: rest.length > 0,
    };
  };

  const filesListFolderContinue = (arg: { cursor: string }) => {
    const limit = arg.cursor.split("-").at(-1);

    return Promise.resolve(
      wrapResult(pageOf(pages.get(arg.cursor) ?? [], Number(limit)))
    );
  };

  const filesListFolder = (arg: {
    path: string;
    recursive?: boolean;
    limit?: number;
  }) => {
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

      return Promise.resolve(wrapResult(pageOf(entries, arg.limit)));
    }

    const entries = [...store.entries()].flatMap(([k, it]) =>
      !root || k === root || k.startsWith(`${root}/`)
        ? [fileMetadataReference(it, k)]
        : []
    );

    return Promise.resolve(wrapResult(pageOf(entries, arg.limit)));
  };

  const filesGetTemporaryLink = (arg: { path: string }) => {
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
        link: `${origin}/${it.id}`,
        metadata: fileMetadata(it, key),
      })
    );
  };

  const sharingCreateSharedLinkWithSettings = (arg: { path: string }) => {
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
  };

  const filesUploadSessionStart = (arg: {
    close: boolean;
    contents: Buffer;
  }) => {
    const id = `session-${sessions.size + 1}`;
    sessions.set(id, [Buffer.from(arg.contents)]);

    return Promise.resolve(wrapResult({ session_id: id }));
  };

  interface SessionCursor {
    offset: number;
    session_id: string;
  }

  // Adds `contents` to a session and returns everything it holds.
  const appendTo = (cursor: SessionCursor, contents: Buffer): Buffer => {
    const parts = [
      ...(sessions.get(cursor.session_id) ?? []),
      Buffer.from(contents),
    ];

    sessions.set(cursor.session_id, parts);

    return Buffer.concat(parts);
  };

  const filesUploadSessionAppendV2 = (arg: {
    close: boolean;
    contents: Buffer;
    cursor: SessionCursor;
  }) => {
    appendTo(arg.cursor, arg.contents);

    return Promise.resolve(wrapResult({}));
  };

  const filesUploadSessionFinish = (arg: {
    commit: { path: string; mode?: { ".tag": string }; mute?: boolean };
    contents: Buffer;
    cursor: SessionCursor;
  }) => {
    const key = keyFromPath(arg.commit.path);
    const item = makeFile(key, appendTo(arg.cursor, arg.contents));
    store.set(key, item);

    return Promise.resolve(wrapResult(fileMetadata(item, key)));
  };

  const fakeAuth = {
    getAccessToken: () => "static-tok",
    setAccessToken: () => null,
  };

  const handlers = {
    auth: fakeAuth,
    filesCopyV2,
    filesDeleteV2,
    filesDownload,
    filesGetMetadata,
    filesGetTemporaryLink,
    filesListFolder,
    filesListFolderContinue,
    filesUpload,
    filesUploadSessionAppendV2,
    filesUploadSessionFinish,
    filesUploadSessionStart,
    sharingCreateSharedLinkWithSettings,
  };

  const reset = (): void => {
    store.clear();
    sessions.clear();
    pages.clear();
    nextId = 0;
  };

  const fetchImpl = (request: Request): Promise<Response> => {
    const id = decodeURIComponent(
      new URL(request.url).pathname.split("/").at(-1) ?? ""
    );

    const file = [...store.values()].find((it) => it.id === id);

    return Promise.resolve(
      file
        ? rangedResponse(request, file.bytes)
        : new Response(null, { status: 404 })
    );
  };

  return {
    client: handlers as unknown as Dropbox,
    fetchImpl,
    handlers,
    makeFile,
    reset,
    store,
  };
};
