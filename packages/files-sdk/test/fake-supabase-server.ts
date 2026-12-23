/**
 * An in-memory Supabase Storage service at `<origin>/storage/v1`: the endpoints
 * `supabase()` and storage-js call. It stores any key it is sent, where the
 * hosted service refuses some characters.
 */
import {
  makeObjectStore,
  serveBytes,
  splitMultipart,
} from "./fake-object-store.js";
import type { StoredObject } from "./fake-object-store.js";

const ROOT = "/storage/v1/object/";

const missing = (): Response =>
  Response.json(
    { error: "not_found", message: "Object not found", statusCode: "404" },
    { status: 400 }
  );

const details = (object: StoredObject) => ({
  cacheControl: object.cacheControl,
  contentLength: object.bytes.byteLength,
  eTag: `"${object.etag}"`,
  lastModified: object.modified.toISOString(),
  mimetype: object.contentType,
  size: object.bytes.byteLength,
});

const parseMetadata = (
  json: string | undefined
): { metadata?: Record<string, string> } =>
  json ? { metadata: JSON.parse(json) } : {};

/** A `Blob` body comes as a form whose unnamed field is the file. */
const readUpload = async (
  request: Request
): Promise<Pick<StoredObject, "bytes" | "contentType" | "metadata">> => {
  const contentType = request.headers.get("content-type") ?? "";

  const bytes = new Uint8Array(await request.arrayBuffer());

  if (contentType.startsWith("multipart/form-data")) {
    const parts = splitMultipart(bytes, contentType);

    const field = (name: string) =>
      parts.find((part) =>
        part.headers.get("content-disposition")?.includes(`name="${name}"`)
      );

    const file = field("");
    const metadata = field("metadata");

    return {
      bytes: file?.body ?? new Uint8Array(),
      contentType: file?.headers.get("content-type") ?? "",
      ...parseMetadata(metadata && Buffer.from(metadata.body).toString()),
    };
  }

  const header = request.headers.get("x-metadata");

  return {
    bytes,
    contentType,
    ...parseMetadata(header ? Buffer.from(header, "base64").toString() : ""),
  };
};

export const makeFakeSupabase = () => {
  const store = makeObjectStore();

  const list = async (request: Request): Promise<Response> => {
    const query = await request.json();

    const page = store.list({
      after: query.cursor && Buffer.from(query.cursor, "base64url").toString(),
      delimiter: query.with_delimiter ? "/" : null,
      limit: query.limit,
      prefix: query.prefix,
    });

    return Response.json({
      folders: page.prefixes.map((key) => ({ key, name: key })),
      hasNext: page.next !== undefined,
      objects: page.objects.map(([key, object]) => ({
        key,
        metadata: details(object),
        name: key,
        updated_at: object.modified.toISOString(),
      })),
      ...(page.next && {
        nextCursor: Buffer.from(page.next).toString("base64url"),
      }),
    });
  };

  const copy = async (request: Request): Promise<Response> => {
    const { destinationKey, sourceKey } = await request.json();
    const source = store.objects.get(sourceKey);

    if (!source) {
      return missing();
    }

    store.put(destinationKey, source);

    return Response.json({ Key: `bucket/${destinationKey}` });
  };

  const info = (key: string): Response => {
    const object = store.objects.get(key);

    return object
      ? Response.json({
          content_type: object.contentType,
          etag: `"${object.etag}"`,
          last_modified: object.modified.toISOString(),
          metadata: object.metadata ?? {},
          name: key,
          size: object.bytes.byteLength,
        })
      : missing();
  };

  const remove = async (request: Request): Promise<Response> => {
    const { prefixes } = await request.json();

    return Response.json(
      prefixes.flatMap((name: string) =>
        store.objects.delete(name) ? [{ name }] : []
      )
    );
  };

  const fetchImpl = async (
    request: Request,
    path = new URL(request.url).pathname
  ): Promise<Response> => {
    const [first = "", ...rest] = path.slice(ROOT.length).split("/");

    if (first === "copy") {
      return await copy(request);
    }

    if (first === "list-v2") {
      return await list(request);
    }

    if (first === "info") {
      return info(decodeURIComponent(rest.slice(1).join("/")));
    }

    if (request.method === "DELETE") {
      return await remove(request);
    }

    const key = decodeURIComponent(rest.join("/"));

    if (request.method === "POST") {
      const cacheControl = request.headers.get("cache-control");

      store.put(key, {
        ...(await readUpload(request)),
        ...(cacheControl && { cacheControl }),
      });

      return Response.json({ Id: key, Key: `bucket/${key}` });
    }

    const object = store.objects.get(key);

    return object
      ? serveBytes(object, request.headers.get("range"))
      : missing();
  };

  return { fetchImpl, store };
};
