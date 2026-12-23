/**
 * An in-memory Cloud Storage JSON API: enough of it for `@google-cloud/storage`
 * itself to upload, read, copy, list and delete.
 */
import { CRC32C } from "@google-cloud/storage";

import {
  makeObjectStore,
  serveBytes,
  splitMultipart,
} from "./fake-object-store.js";
import type { StoredObject } from "./fake-object-store.js";

const crc32c = (bytes: Uint8Array): string => {
  const hash = new CRC32C();
  hash.update(Buffer.from(bytes));

  return hash.toString();
};

const resource = (name: string, object: StoredObject) => ({
  contentType: object.contentType,
  crc32c: crc32c(object.bytes),
  etag: object.etag,
  kind: "storage#object",
  name,
  size: String(object.bytes.byteLength),
  updated: object.modified.toISOString(),
  ...(object.cacheControl && { cacheControl: object.cacheControl }),
  ...(object.metadata && { metadata: object.metadata }),
});

const missing = (key: string): Response =>
  Response.json(
    { error: { code: 404, message: `No such object: ${key}` } },
    { status: 404 }
  );

export const makeFakeGcs = () => {
  const store = makeObjectStore();

  const upload = async (request: Request, url: URL): Promise<Response> => {
    const [info, media] = splitMultipart(
      new Uint8Array(await request.arrayBuffer()),
      request.headers.get("content-type") ?? ""
    );

    const fields = JSON.parse(Buffer.from(info?.body ?? "").toString() || "{}");
    const name = url.searchParams.get("name") ?? fields.name;

    const stored = store.put(name, {
      bytes: media?.body ?? new Uint8Array(),
      cacheControl: fields.cacheControl,
      contentType:
        fields.contentType ??
        media?.headers.get("content-type") ??
        "application/octet-stream",
      metadata: fields.metadata,
    });

    return Response.json(resource(name, stored));
  };

  const list = ({ searchParams }: URL): Response => {
    const token = searchParams.get("pageToken");

    const page = store.list({
      after: token && Buffer.from(token, "base64url").toString(),
      delimiter: searchParams.get("delimiter"),
      limit: Number(searchParams.get("maxResults") ?? 1000),
      prefix: searchParams.get("prefix"),
    });

    return Response.json({
      items: page.objects.map(([name, object]) => resource(name, object)),
      ...(page.prefixes.length > 0 && { prefixes: page.prefixes }),
      ...(page.next && {
        nextPageToken: Buffer.from(page.next).toString("base64url"),
      }),
    });
  };

  const fetchImpl = async (
    request: Request,
    path = new URL(request.url).pathname
  ): Promise<Response> => {
    const url = new URL(request.url);

    if (path.startsWith("/upload/storage/v1/b/")) {
      return await upload(request, url);
    }

    const [, target = "", copyTo] =
      /^(?:\/storage\/v1)?\/b\/[^/]+\/o\/?(?<key>[^/]*)(?:\/rewriteTo\/b\/[^/]+\/o\/(?<to>[^/]+))?$/u.exec(
        path
      ) ?? [];

    if (!target) {
      return list(url);
    }

    const key = decodeURIComponent(target);
    const object = store.objects.get(key);

    if (!object) {
      return missing(key);
    }

    if (copyTo) {
      const to = decodeURIComponent(copyTo);

      return Response.json({
        done: true,
        resource: resource(to, store.put(to, object)),
      });
    }

    if (request.method === "DELETE") {
      store.objects.delete(key);

      return new Response(null, { status: 204 });
    }

    return url.searchParams.get("alt") === "media"
      ? serveBytes(object, request.headers.get("range"), {
          "x-goog-hash": `crc32c=${crc32c(object.bytes)}`,
          "x-goog-stored-content-encoding": "identity",
        })
      : Response.json(resource(key, object));
  };

  return { fetchImpl, store };
};
