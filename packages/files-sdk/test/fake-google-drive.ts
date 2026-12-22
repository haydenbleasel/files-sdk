/**
 * An in-memory Google Drive: the slice of `drive_v3.Drive` that `googleDrive()`
 * calls, over files addressed by id.
 */
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";

export interface FakeFile {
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

export const STABLE_MODIFIED = "2024-01-02T03:04:05.000Z";

const drain = async (body: Readable | undefined): Promise<Buffer> => {
  const chunks: Buffer[] = [];

  if (body) {
    for await (const chunk of body as AsyncIterable<Uint8Array>) {
      chunks.push(Buffer.from(chunk));
    }
  }

  return Buffer.concat(chunks);
};

const permissionsCreate = (_params: unknown) =>
  Promise.resolve({ data: { id: "perm-1" } });

export const makeFakeGoogleDrive = () => {
  const store = new Map<string, FakeFile>();

  // The bytes each file id holds.
  const contents = new Map<string, Buffer>();
  let nextId = 0;

  const newId = (): string => {
    nextId += 1;

    return `id-${nextId}`;
  };

  const filesCreate = async (params: unknown) => {
    const p = params as {
      requestBody: {
        name: string;
        parents?: string[];
        appProperties?: Record<string, string>;
        mimeType?: string;
      };
      media?: { body: Readable; mimeType?: string };
    };

    const bytes = await drain(p.media?.body);
    const size = bytes.byteLength;
    const id = newId();
    contents.set(id, bytes);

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
  };

  const filesUpdate = async (params: unknown) => {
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

    const bytes = await drain(p.media?.body);
    const size = bytes.byteLength;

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
    contents.set(existing.id, bytes);

    return { data: file };
  };

  const filesList = (params: unknown) => {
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

      const wantValue = rawValue
        .replaceAll("\\'", "'")
        .replaceAll("\\\\", "\\");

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

    // Page tokens are opaque to the adapter; the fake encodes the next offset.
    const start = Number(p.pageToken ?? 0);
    const end = start + (p.pageSize ?? 100);

    return Promise.resolve({
      data: {
        files: matches.slice(start, end),
        ...(end < matches.length && { nextPageToken: String(end) }),
      },
    });
  };

  const filesGet = (params: unknown, requestOpts?: unknown) => {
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
      const full = contents.get(file.id) ?? Buffer.alloc(0);
      let body = full;

      if (rangeHeader) {
        const m = /bytes=(?<start>\d+)-(?<end>\d*)/u.exec(rangeHeader);
        const start = Number(m?.[1] ?? 0);

        if (start >= full.length) {
          throw Object.assign(new Error("Request range not satisfiable"), {
            code: 416,
          });
        }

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

  const filesDelete = (params: unknown) => {
    const p = params as { fileId: string };

    if (!store.has(p.fileId)) {
      throw Object.assign(new Error("Not Found"), { code: 404 });
    }

    store.delete(p.fileId);
    contents.delete(p.fileId);

    return Promise.resolve({ data: undefined });
  };

  const filesCopy = (params: unknown) => {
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
      // Drive applies a copy's changes on top of the source's own fields.
      appProperties: { ...src.appProperties, ...p.requestBody.appProperties },
      id,
      md5Checksum: src.md5Checksum,
      mimeType: src.mimeType,
      modifiedTime: STABLE_MODIFIED,
      name: p.requestBody.name,
      parents: p.requestBody.parents,
      size: src.size,
    };

    store.set(id, file);
    contents.set(id, contents.get(src.id) ?? Buffer.alloc(0));

    return Promise.resolve({ data: file });
  };

  const fakeDriveClient = {
    files: {
      copy: filesCopy,
      create: filesCreate,
      delete: filesDelete,
      get: filesGet,
      list: filesList,
      update: filesUpdate,
    },
    permissions: { create: permissionsCreate },
  };

  const reset = (): void => {
    store.clear();
    contents.clear();
    nextId = 0;
  };

  return { client: fakeDriveClient, contents, reset, store };
};
