/**
 * An in-memory Azure Blob service at `<origin>/<account>`: enough of the REST
 * API for `@azure/storage-blob` itself to upload (whole or in blocks), read,
 * copy, list, and delete one by one or in a batch.
 */
import {
  makeObjectStore,
  serveBytes,
  splitMultipart,
} from "./fake-object-store.js";
import type { StoredObject } from "./fake-object-store.js";

const META = "x-ms-meta-";

const xml = (body: string): Response =>
  new Response(`<?xml version="1.0" encoding="utf-8"?>${body}`, {
    headers: { "content-type": "application/xml" },
  });

const escapeXml = (text: string): string =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

const failure = (status: number, code: string): Response =>
  new Response(
    `<?xml version="1.0" encoding="utf-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
    {
      headers: { "content-type": "application/xml", "x-ms-error-code": code },
      status,
    }
  );

const headersOf = (object: StoredObject): Record<string, string> => ({
  etag: `"${object.etag}"`,
  "last-modified": object.modified.toUTCString(),
  "x-ms-blob-type": "BlockBlob",
  ...(object.cacheControl && { "cache-control": object.cacheControl }),
  ...Object.fromEntries(
    Object.entries(object.metadata ?? {}).map(([name, value]) => [
      `${META}${name}`,
      value,
    ])
  ),
});

const written = (object: StoredObject, status = 201): Response =>
  new Response(null, { headers: headersOf(object), status });

/** The key in a path as sent: `/<account>/<container>/<key>`. */
/** Azure stores a backslash in a name as a slash, as Azurite does. */
const keyOf = (path: string): string =>
  decodeURIComponent(path.split("/").slice(3).join("/")).replaceAll("\\", "/");

const metadataOf = (headers: Headers): Record<string, string> =>
  Object.fromEntries(
    [...headers].flatMap(([name, value]) =>
      name.startsWith(META) ? [[name.slice(META.length), value]] : []
    )
  );

export const makeFakeAzure = () => {
  const store = makeObjectStore();
  // Uncommitted blocks, by key and then block ID.
  const staged = new Map<string, Map<string, Uint8Array>>();

  const list = ({ searchParams }: URL): Response => {
    const marker = searchParams.get("marker");

    const page = store.list({
      after: marker && Buffer.from(marker, "base64url").toString(),
      delimiter: searchParams.get("delimiter"),
      limit: Number(searchParams.get("maxresults") ?? 5000),
      prefix: searchParams.get("prefix"),
    });

    const blobs = page.objects.map(
      ([name, object]) =>
        `<Blob><Name>${escapeXml(name)}</Name><Properties><Last-Modified>${object.modified.toUTCString()}</Last-Modified><Etag>${object.etag}</Etag><Content-Length>${object.bytes.byteLength}</Content-Length><Content-Type>${object.contentType}</Content-Type><BlobType>BlockBlob</BlobType></Properties></Blob>`
    );

    const prefixes = page.prefixes.map(
      (name) => `<BlobPrefix><Name>${escapeXml(name)}</Name></BlobPrefix>`
    );

    return xml(
      `<EnumerationResults><Blobs>${blobs.join("")}${prefixes.join("")}</Blobs><NextMarker>${
        page.next ? Buffer.from(page.next).toString("base64url") : ""
      }</NextMarker></EnumerationResults>`
    );
  };

  /** Each sub-request is an HTTP message; so is each part of the answer. */
  const batch = async (request: Request): Promise<Response> => {
    const parts = splitMultipart(
      new Uint8Array(await request.arrayBuffer()),
      request.headers.get("content-type") ?? ""
    );

    const answers = parts.map(({ body, headers }) => {
      const line = Buffer.from(body).toString().split("\r\n", 1)[0] ?? "";
      const [, path = ""] = line.split(" ");
      const found = store.objects.delete(keyOf(path.split("?")[0] ?? ""));

      const status = found
        ? "202 Accepted"
        : "404 The specified blob does not exist.\r\nx-ms-error-code: BlobNotFound";

      return `--batch\r\nContent-Type: application/http\r\nContent-ID: ${headers.get("content-id")}\r\n\r\nHTTP/1.1 ${status}\r\n\r\n`;
    });

    return new Response(`${answers.join("")}--batch--`, {
      headers: { "content-type": "multipart/mixed; boundary=batch" },
      status: 202,
    });
  };

  const put = async (
    request: Request,
    url: URL,
    key: string
  ): Promise<Response> => {
    const { headers } = request;
    const source = headers.get("x-ms-copy-source");

    if (source) {
      const from = store.objects.get(keyOf(new URL(source).pathname));

      return from
        ? written(store.put(key, from), 202)
        : failure(404, "CannotVerifyCopySource");
    }

    const bytes = new Uint8Array(await request.arrayBuffer());
    const comp = url.searchParams.get("comp");
    const blocks = staged.get(key) ?? new Map<string, Uint8Array>();

    if (comp === "block") {
      blocks.set(url.searchParams.get("blockid") ?? "", bytes);
      staged.set(key, blocks);

      return new Response(null, { status: 201 });
    }

    const ids = [
      ...Buffer.from(bytes)
        .toString()
        .matchAll(/<Latest>(?<id>[^<]*)<\/Latest>/gu),
    ].map((match) => match.groups?.id ?? "");

    const cacheControl = headers.get("x-ms-blob-cache-control");

    const object = store.put(key, {
      bytes:
        comp === "blocklist"
          ? Buffer.concat(ids.map((id) => blocks.get(id) ?? new Uint8Array()))
          : bytes,
      contentType:
        headers.get("x-ms-blob-content-type") ?? "application/octet-stream",
      metadata: metadataOf(headers),
      ...(cacheControl && { cacheControl }),
    });

    staged.delete(key);

    return written(object);
  };

  const fetchImpl = async (
    request: Request,
    path = new URL(request.url).pathname
  ): Promise<Response> => {
    const url = new URL(request.url);

    if (url.searchParams.get("comp") === "batch") {
      return await batch(request);
    }

    if (url.searchParams.get("restype") === "container") {
      return list(url);
    }

    const key = keyOf(path);

    if (request.method === "PUT") {
      return await put(request, url, key);
    }

    const object = store.objects.get(key);

    if (!object) {
      return failure(404, "BlobNotFound");
    }

    if (request.method === "DELETE") {
      store.objects.delete(key);

      return new Response(null, { status: 202 });
    }

    const ifMatch = request.headers.get("if-match");

    if (ifMatch && ifMatch !== `"${object.etag}"`) {
      return failure(412, "ConditionNotMet");
    }

    const answer = serveBytes(
      object,
      request.headers.get("x-ms-range") ?? request.headers.get("range"),
      headersOf(object)
    );

    return answer.status === 416 ? failure(416, "InvalidRange") : answer;
  };

  return { fetchImpl, store };
};
