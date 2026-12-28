/**
 * An in-memory Box: the slice of `BoxClient` that `box()` calls, over a folder
 * tree addressed by id. Its download URLs point at `origin`, which `fetchImpl`
 * answers.
 */
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import type { BoxClient } from "box-typescript-sdk-gen";

import { rangedResponse } from "./ranged-response.js";

export interface FakeFile {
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

export interface FakeFolder {
  type: "folder";
  id: string;
  name: string;
  parentId: string | null;
}

export type FakeItem = FakeFile | FakeFolder;

// Existing-file chunked upload sessions. Models Box's server-side checks:
// per-part SHA-1 digests and content ranges must match the bytes, and the
// commit digest must match the whole file.
interface FakeSession {
  fileId: string;
  fileName?: string;
  fileSize: number;
  received: Buffer[];
}

export const STABLE_MODIFIED = "2024-01-02T03:04:05Z";

export const ROOT_ID = "0";

// Construct a BoxApiError-shaped object — matches the duck-typing in
// `mapBoxError` (looks for `responseInfo.statusCode` / `responseInfo.code`).
export const boxApiError = (
  statusCode: number,
  code: string,
  message?: string
) => {
  const err = new Error(message ?? code) as Error & {
    responseInfo: { statusCode: number; code: string };
  };

  err.responseInfo = { code, statusCode };

  return err;
};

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

const FAKE_PART_SIZE = 20 * 1024 * 1024;

const sha1Base64 = (data: Buffer): string =>
  createHash("sha1").update(data).digest("base64");

export const makeFakeBox = (origin = "https://dl.box.test") => {
  const store = new Map<string, FakeItem>();
  const sessions = new Map<string, FakeSession>();
  let nextId = 0;

  const newId = (): string => {
    nextId += 1;

    return `id_${nextId}`;
  };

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

  // The folders above an item, from the root down, as Box lists them.
  const pathCollectionOf = (item: FakeItem) => {
    const entries: { id: string; name: string; type: "folder" }[] = [];
    let at = item.parentId === null ? undefined : store.get(item.parentId);

    while (at?.type === "folder") {
      entries.unshift({ id: at.id, name: at.name, type: "folder" });
      at = at.parentId === null ? undefined : store.get(at.parentId);
    }

    return { entries, totalCount: entries.length };
  };

  const getFolderById = (folderId: string) => {
    const folder = store.get(folderId);

    if (!folder || folder.type !== "folder") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    return Promise.resolve({
      id: folder.id,
      name: folder.name,
      pathCollection: pathCollectionOf(folder),
      type: "folder",
    });
  };

  const getFolderItems = (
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
      return Promise.reject(boxApiError(404, "not_found", "folder not found"));
    }

    const query = optionals?.queryParams;

    // Box rejects offset paging past 10000; marker paging is the fix.
    if ((query?.offset ?? 0) > 10_000) {
      return Promise.reject(
        boxApiError(400, "bad_request", "offset too large")
      );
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
  };

  const createFolder = (body: { name: string; parent: { id: string } }) => {
    const parent = store.get(body.parent.id);

    if (!parent || parent.type !== "folder") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    const existing = findChild(body.parent.id, body.name);

    if (existing) {
      return Promise.reject(boxApiError(409, "item_name_in_use"));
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
  };

  const getFileById = (fileId: string) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    return Promise.resolve({
      etag: file.etag,
      id: file.id,
      modifiedAt: file.modifiedAt,
      name: file.name,
      pathCollection: pathCollectionOf(file),
      sharedLink: file.sharedLink,
      size: file.size,
      type: "file",
    });
  };

  const deleteFileById = (fileId: string) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    store.delete(fileId);

    return Promise.resolve();
  };

  const copyFile = (
    fileId: string,
    body: { name?: string; parent: { id: string } }
  ) => {
    const src = store.get(fileId);

    if (!src || src.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    const dest = store.get(body.parent.id);

    if (!dest || dest.type !== "folder") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    const name = body.name ?? src.name;

    if (findChild(body.parent.id, name)) {
      return Promise.reject(boxApiError(409, "item_name_in_use"));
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
  };

  const uploadFile = async (body: {
    attributes: { name: string; parent: { id: string } };
    file: unknown;
  }) => {
    const parent = store.get(body.attributes.parent.id);

    if (!parent || parent.type !== "folder") {
      throw boxApiError(404, "not_found");
    }

    const existing = findChild(body.attributes.parent.id, body.attributes.name);

    if (existing) {
      throw boxApiError(409, "item_name_in_use");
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
  };

  const uploadFileVersion = async (
    fileId: string,
    body: { attributes: { name: string }; file: unknown }
  ) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      throw boxApiError(404, "not_found");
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
  };

  const uploadBigFile = async (
    file: unknown,
    fileName: string,
    fileSize: number,
    parentFolderId: string
  ) => {
    const parent = store.get(parentFolderId);

    if (!parent || parent.type !== "folder") {
      throw boxApiError(404, "not_found");
    }

    // The SDK helper always opens a NEW-file session, which Box refuses when
    // the name is already taken in that folder.
    if (findChild(parentFolderId, fileName)) {
      throw boxApiError(409, "item_name_in_use");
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
  };

  const createFileUploadSessionForExistingFile = (
    fileId: string,
    body: { fileSize: number; fileName?: string }
  ) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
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
  };

  const uploadFilePart = async (
    sessionId: string,
    stream: unknown,
    headers: { digest: string; contentRange: string }
  ) => {
    const session = sessions.get(sessionId);

    if (!session) {
      throw boxApiError(404, "not_found");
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
      throw boxApiError(400, "bad_digest");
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
  };

  const createFileUploadSessionCommit = (
    sessionId: string,
    body: { parts: { partId?: string }[] },
    headers: { digest: string }
  ) => {
    const session = sessions.get(sessionId);

    if (!session) {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    const bytes = Buffer.concat(session.received);

    if (
      body.parts.length !== session.received.length ||
      bytes.byteLength !== session.fileSize ||
      headers.digest !== `sha=${sha1Base64(bytes)}`
    ) {
      return Promise.reject(boxApiError(400, "bad_digest"));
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
  };

  const getDownloadFileUrl = (fileId: string) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    return Promise.resolve(`${origin}/${fileId}`);
  };

  const downloadFile = (fileId: string) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    return Promise.resolve(Readable.from(file.bytes));
  };

  const addShareLinkToFile = (
    fileId: string,
    _body: unknown,
    _query: unknown
  ) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    if (file.sharedLink) {
      return Promise.reject(boxApiError(409, "item_name_in_use"));
    }

    file.sharedLink = {
      downloadUrl: `https://app.box.test/d/${fileId}/dl`,
      url: `https://app.box.test/s/${fileId}`,
    };

    return Promise.resolve({ id: fileId, sharedLink: file.sharedLink });
  };

  const getSharedLinkForFile = (fileId: string, _query: unknown) => {
    const file = store.get(fileId);

    if (!file || file.type !== "file") {
      return Promise.reject(boxApiError(404, "not_found"));
    }

    return Promise.resolve({ id: fileId, sharedLink: file.sharedLink });
  };

  const fakeClient = {
    chunkedUploads: {
      createFileUploadSessionCommit,
      createFileUploadSessionForExistingFile,
      uploadBigFile,
      uploadFilePart,
    },
    downloads: {
      downloadFile,
      getDownloadFileUrl,
    },
    files: {
      copyFile,
      deleteFileById,
      getFileById,
    },
    folders: {
      createFolder,
      getFolderById,
      getFolderItems,
    },
    sharedLinksFiles: {
      addShareLinkToFile,
      getSharedLinkForFile,
    },
    uploads: {
      uploadFile,
      uploadFileVersion,
    },
  } as unknown as BoxClient;

  const reset = (): void => {
    store.clear();
    sessions.clear();
    nextId = 0;
    seedRoot();
  };

  const fetchImpl = (request: Request): Promise<Response> => {
    const file = store.get(
      new URL(request.url).pathname.split("/").at(-1) ?? ""
    );

    return Promise.resolve(
      file?.type === "file"
        ? rangedResponse(request, file.bytes)
        : new Response(null, { status: 404 })
    );
  };

  seedRoot();

  return { client: fakeClient, fetchImpl, reset, store };
};
