/**
 * An in-memory Bunny Storage zone. It is a file tree: repeated slashes
 * collapse, a listing reads one directory, and deleting a path that ends in a
 * slash deletes everything below it.
 */
import { makeObjectStore, serveBytes } from "./fake-object-store.js";
import type { StoredObject } from "./fake-object-store.js";

export const BUNNY_HOST = "storage.bunnycdn.com";

const entryOf = (zone: string, key: string, object?: StoredObject) => {
  const at = key.lastIndexOf("/") + 1;

  return {
    Checksum: object?.etag ?? null,
    ContentType: object?.contentType ?? "",
    DateCreated: "2026-01-01T00:00:00.000",
    Guid: key,
    IsDirectory: object === undefined,
    LastChanged: "2026-01-01T00:00:00.000",
    Length: object?.bytes.byteLength ?? 0,
    ObjectName: key.slice(at),
    Path: `/${zone}/${key.slice(0, at)}`,
    ReplicatedZones: null,
    ServerId: 1,
    StorageZoneId: 1,
    StorageZoneName: zone,
    UserId: "user",
  };
};

const missing = (): Response =>
  Response.json(
    { HttpCode: 404, Message: "Object Not Found" },
    { status: 404 }
  );

export const makeFakeBunny = () => {
  const store = makeObjectStore();

  const list = (zone: string, prefix: string): Response => {
    const { objects, prefixes } = store.list({ delimiter: "/", prefix });

    return Response.json([
      ...objects.map(([key, object]) => entryOf(zone, key, object)),
      ...prefixes.map((folder) => entryOf(zone, folder.slice(0, -1))),
    ]);
  };

  const remove = (key: string): Response => {
    const doomed = [...store.objects.keys()].filter((name) =>
      key === "" || key.endsWith("/") ? name.startsWith(key) : name === key
    );

    for (const name of doomed) {
      store.objects.delete(name);
    }

    return doomed.length > 0 ? Response.json({ HttpCode: 200 }) : missing();
  };

  const fetchImpl = async (request: Request): Promise<Response> => {
    const [zone = "", ...rest] = new URL(request.url).pathname
      .slice(1)
      .replaceAll(/\/{2,}/gu, "/")
      .split("/");

    const key = decodeURIComponent(rest.join("/"));

    if (request.method === "PUT") {
      const bytes = new Uint8Array(await request.arrayBuffer());

      // A path that ends in a slash creates a directory, and stores nothing.
      if (!key.endsWith("/")) {
        store.put(key, {
          bytes,
          contentType: request.headers.get("override-content-type") ?? "",
        });
      }

      return Response.json({ HttpCode: 201 }, { status: 201 });
    }

    if (request.method === "DELETE") {
      return remove(key);
    }

    if (key === "" || key.endsWith("/")) {
      return list(zone, key);
    }

    const object = store.objects.get(key);

    if (!object) {
      return missing();
    }

    return request.method === "DESCRIBE"
      ? Response.json(entryOf(zone, key, object))
      : serveBytes(object, null);
  };

  return { fetchImpl, store };
};
