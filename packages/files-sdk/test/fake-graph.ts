/**
 * An in-memory OneDrive or SharePoint drive: the Microsoft Graph routes that
 * `onedrive()` calls. A copy's monitor URL points at `monitorOrigin`, which
 * `fetchImpl` answers.
 */
import { Buffer } from "node:buffer";

import { GraphError } from "@microsoft/microsoft-graph-client";
import type { Client } from "@microsoft/microsoft-graph-client";

export interface FakeItem {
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

export const STABLE_MODIFIED = "2024-01-02T03:04:05.000Z";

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

const bodyToBuffer = (body: unknown): Buffer => {
  if (Buffer.isBuffer(body)) {
    return body;
  }

  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }

  return Buffer.from(String(body));
};

/** The slice of `content` a `Range` header asks for. */
const sliceOf = (content: Buffer, range: string | undefined): Buffer => {
  const match = /^bytes=(?<start>\d+)-(?<end>\d*)$/u.exec(range ?? "");

  if (!match) {
    return content;
  }

  const start = Number(match.groups?.start);

  if (start >= content.byteLength) {
    throw new GraphError(416, "The range is not satisfiable");
  }

  return content.subarray(
    start,
    match.groups?.end ? Number(match.groups.end) + 1 : undefined
  );
};

export const makeFakeGraph = (
  monitorOrigin = "https://copy-monitor.example.com"
) => {
  // keyed by virtual path under root
  const store = new Map<string, FakeItem>();
  let nextId = 0;

  const newId = (): string => {
    nextId += 1;

    return `id-${nextId}`;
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

  const get = (apiPath: string, responseType?: string): Promise<unknown> => {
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

      // Only a file has content.
      if (!it || it.isFolder) {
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

  const post = (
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
        .replace(/^\/drive(?:s\/[^/]+)?\/root:?\/?/u, "")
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
              Location: `${monitorOrigin}/${newItem.id}`,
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

  const put = (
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
    // Unlike a copy, an upload by path creates the folders above it.
    const parents = parsed.virtualPath.split("/").slice(0, -1);

    for (const [index] of parents.entries()) {
      const folder = parents.slice(0, index + 1).join("/");

      if (!store.has(folder)) {
        store.set(folder, {
          ...makeItem(folder, Buffer.alloc(0), "application/octet-stream"),
          isFolder: true,
        });
      }
    }

    const item = makeItem(parsed.virtualPath, buf, ct);
    store.set(parsed.virtualPath, item);

    return Promise.resolve(itemToDriveItem(item));
  };

  const remove = (apiPath: string): Promise<void> => {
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

  // Every request the client's builder can make, with paging and ranges applied.
  const request = (path: string) => {
    const headers: Record<string, string> = {};
    const [route = "", query] = path.split("?", 2);
    const skip = Number(new URLSearchParams(query).get("$skiptoken") ?? 0);
    let top = Number(new URLSearchParams(query).get("$top") ?? 200);
    let responseType: string | undefined;

    const builder = {
      delete: () => remove(route),
      async get() {
        const result = await get(route, responseType);

        if (route.endsWith("/content")) {
          const whole = store.get(
            parseItemPath(route)?.virtualPath ?? ""
          )?.bytes;

          const slice = new Uint8Array(
            sliceOf(whole ?? Buffer.alloc(0), headers.Range)
          );

          return responseType === "stream"
            ? new Blob([slice]).stream()
            : slice.buffer;
        }

        if (route.endsWith("/children")) {
          const { value } = result as { value: unknown[] };
          const next = skip + top;

          return {
            value: value.slice(skip, next),
            ...(next < value.length && {
              "@odata.nextLink": `https://graph.microsoft.com/v1.0${route}?$top=${top}&$skiptoken=${next}`,
            }),
          };
        }

        return result;
      },
      header(name: string, value: string) {
        headers[name] = value;

        return builder;
      },
      post: (body: unknown) => post(route, body, responseType),
      put: (body: unknown) => put(route, body, headers),
      query: () => builder,
      responseType(type: string) {
        responseType = type;

        return builder;
      },
      top(count: number) {
        top = count;

        return builder;
      },
    };

    return builder;
  };

  const reset = (): void => {
    store.clear();
    nextId = 0;
  };

  return {
    client: { api: request } as unknown as Client,
    delete: remove,
    /** Answers the copy monitor: every copy finished before it was polled. */
    fetchImpl: (_request: Request): Promise<Response> =>
      Promise.resolve(Response.json({ status: "completed" })),
    get,
    post,
    put,
    reset,
    store,
  };
};
