/**
 * An in-memory Vercel Blob: the control API that `@vercel/blob` calls when
 * `VERCEL_BLOB_API_URL` points at `origin`, and the store's own URLs, served
 * from `<origin>/store/`.
 */
import { makeObjectStore, serveBytes } from "./fake-object-store.js";
import type { StoredObject } from "./fake-object-store.js";

const STORE = "/store/";

const missing = (): Response =>
  Response.json(
    {
      error: {
        code: "not_found",
        message: "The requested blob does not exist",
      },
    },
    { status: 404 }
  );

export const makeFakeVercelBlob = (origin: string) => {
  const store = makeObjectStore();

  const urlOf = (key: string): string =>
    `${origin}${STORE}${key.split("/").map(encodeURIComponent).join("/")}`;

  /** A blob is named by its pathname or by its URL. */
  const keyOf = (target: string): string =>
    target.startsWith(`${origin}${STORE}`)
      ? decodeURIComponent(target.slice(origin.length + STORE.length))
      : target;

  const describeBlob = (key: string, object: StoredObject) => ({
    cacheControl: object.cacheControl,
    contentDisposition: "inline",
    contentType: object.contentType,
    downloadUrl: `${urlOf(key)}?download=1`,
    etag: `"${object.etag}"`,
    pathname: key,
    size: object.bytes.byteLength,
    uploadedAt: object.modified.toISOString(),
    url: urlOf(key),
  });

  const list = ({ searchParams }: URL): Response => {
    const cursor = searchParams.get("cursor");

    const page = store.list({
      after: cursor && Buffer.from(cursor, "base64url").toString(),
      delimiter: searchParams.get("mode") === "folded" ? "/" : null,
      limit: Number(searchParams.get("limit") ?? 1000),
      prefix: searchParams.get("prefix"),
    });

    return Response.json({
      blobs: page.objects.map(([key, object]) => describeBlob(key, object)),
      folders: page.prefixes,
      hasMore: page.next !== undefined,
      ...(page.next && {
        cursor: Buffer.from(page.next).toString("base64url"),
      }),
    });
  };

  const put = async (request: Request, url: URL): Promise<Response> => {
    const { headers } = request;
    const key = url.searchParams.get("pathname") ?? "";
    const from = url.searchParams.get("fromUrl");
    const source = from === null ? null : store.objects.get(keyOf(from));

    if (source === undefined) {
      return missing();
    }

    const maxAge = headers.get("x-cache-control-max-age");

    const object = store.put(key, {
      bytes: source?.bytes ?? new Uint8Array(await request.arrayBuffer()),
      cacheControl: `public, max-age=${maxAge ?? 2_592_000}`,
      contentType: headers.get("x-content-type") ?? Bun.file(key).type,
    });

    return Response.json(describeBlob(key, object));
  };

  const remove = async (request: Request): Promise<Response> => {
    const { urls } = await request.json();

    for (const url of urls) {
      store.objects.delete(keyOf(url));
    }

    return Response.json(null);
  };

  const fetchImpl = async (
    request: Request,
    path = new URL(request.url).pathname
  ): Promise<Response> => {
    const url = new URL(request.url);

    if (path.startsWith(STORE)) {
      const object = store.objects.get(keyOf(`${origin}${path}`));

      return object
        ? serveBytes(object, request.headers.get("range"))
        : new Response("not found", { status: 404 });
    }

    if (path === "/delete") {
      return await remove(request);
    }

    if (request.method === "PUT") {
      return await put(request, url);
    }

    const target = url.searchParams.get("url");

    if (target === null) {
      return list(url);
    }

    const key = keyOf(target);
    const object = store.objects.get(key);

    return object ? Response.json(describeBlob(key, object)) : missing();
  };

  return { fetchImpl, store };
};
