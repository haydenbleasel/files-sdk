// An in-memory, path-style S3 endpoint exposed as an injectable `fetch`
// implementation. Backs the s3-fetch core and r2 `client: "fetch"` tests —
// enough of the REST surface (PutObject, GetObject + Range, HeadObject,
// DeleteObject(s), CopyObject, ListObjectsV2, and multipart uploads) to
// exercise every code path without a network.

import { createHash } from "node:crypto";

export interface FakeS3Object {
  bytes: Uint8Array;
  type: string;
  meta: Record<string, string>;
  cacheControl?: string;
  etag: string;
  lastModified: string;
}

/** An open multipart upload: the object it becomes, and its parts so far. */
export interface FakeS3Upload {
  key: string;
  object: Pick<FakeS3Object, "cacheControl" | "meta" | "type">;
  parts: Map<number, { bytes: Uint8Array; etag: string }>;
}

export interface FakeS3 {
  /**
   * Answers one request. `path` is the path as sent, for a caller that has it:
   * a `Request` resolves `.` and `..` segments, which S3 itself doesn't.
   */
  fetchImpl: (request: Request, path?: string) => Promise<Response>;
  requests: Request[];
  store: Map<string, FakeS3Object>;
  /** The multipart uploads neither completed nor aborted, by upload id. */
  uploads: Map<string, FakeS3Upload>;
  /** Parts per ListParts page. S3's own maximum, 1000, by default. */
  partsPerPage: number;
  /** When set, the next CopyObject returns 200 with an `<Error>` body. */
  failNextCopyWith200: boolean;
  /** When `true`, every request returns 403 AccessDenied. */
  denyAll: boolean;
  seed: (key: string, text: string, type?: string) => void;
}

const escapeXml = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");

const errorXml = (code: string, message: string): string =>
  `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${escapeXml(message)}</Message></Error>`;

const errorResponse = (
  status: number,
  code: string,
  message: string
): Response =>
  new Response(errorXml(code, message), {
    headers: { "content-type": "application/xml" },
    status,
  });

const objectHeaders = (obj: FakeS3Object): Record<string, string> => ({
  "content-length": String(obj.bytes.byteLength),
  "content-type": obj.type,
  ...(obj.cacheControl && { "cache-control": obj.cacheControl }),
  etag: `"${obj.etag}"`,
  "last-modified": obj.lastModified,
  ...Object.fromEntries(
    Object.entries(obj.meta).map(([name, value]) => [
      `x-amz-meta-${name}`,
      value,
    ])
  ),
});

const parseRange = (
  header: string,
  size: number
): { start: number; end: number } | null => {
  const match = /^bytes=(?<from>\d+)-(?<to>\d*)$/u.exec(header);

  if (!match?.groups) {
    return null;
  }

  const start = Number(match.groups.from);

  const end = match.groups.to
    ? Math.min(Number(match.groups.to), size - 1)
    : size - 1;

  return { end, start };
};

const unescapeXml = (text: string): string =>
  text
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll(/&#x(?<hex>[\da-f]+);/giu, (_, hex: string) =>
      String.fromCodePoint(Number.parseInt(hex, 16))
    )
    .replaceAll("&amp;", "&");

// What the strictest S3-compatible services take (Oracle Cloud documents these
// three). Real S3 accepts a CRC32 as well.
const DELETE_CHECKSUMS = [
  "content-md5",
  "x-amz-checksum-crc32c",
  "x-amz-checksum-sha256",
];

const deleteObjects = async (
  store: Map<string, FakeS3Object>,
  request: Request
): Promise<Response> => {
  if (!DELETE_CHECKSUMS.some((name) => request.headers.has(name))) {
    return errorResponse(
      400,
      "InvalidRequest",
      "Missing required header for this request: Content-MD5"
    );
  }

  const xml = await request.text();
  const md5 = request.headers.get("content-md5");

  if (md5 && md5 !== createHash("md5").update(xml).digest("base64")) {
    return errorResponse(
      400,
      "BadDigest",
      "The Content-MD5 you specified did not match what we received."
    );
  }

  const keys = [...xml.matchAll(/<Key>(?<key>[^<]*)<\/Key>/gu)].map((match) =>
    unescapeXml(match.groups?.key ?? "")
  );

  for (const key of keys) {
    store.delete(key);
  }

  const deleted = keys.map(
    (key) => `<Deleted><Key>${escapeXml(key)}</Key></Deleted>`
  );

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><DeleteResult>${deleted.join("")}</DeleteResult>`,
    { headers: { "content-type": "application/xml" }, status: 200 }
  );
};

const listResponse = (
  store: Map<string, FakeS3Object>,
  params: URLSearchParams
): Response => {
  const prefix = params.get("prefix") ?? "";
  const delimiter = params.get("delimiter");
  const maxKeys = Number(params.get("max-keys") ?? 1000);
  const token = params.get("continuation-token");

  const matching = [...store.keys()]
    .filter((key) => key.startsWith(prefix))
    .toSorted();

  const contents: string[] = [];
  const prefixes = new Set<string>();
  let truncated = false;
  let nextToken = "";

  for (const key of matching) {
    if (token && key <= token) {
      continue;
    }

    if (delimiter) {
      const rest = key.slice(prefix.length);
      const at = rest.indexOf(delimiter);

      if (at !== -1) {
        prefixes.add(prefix + rest.slice(0, at + delimiter.length));
        continue;
      }
    }

    if (contents.length >= maxKeys) {
      truncated = true;
      break;
    }

    const obj = store.get(key) as FakeS3Object;
    contents.push(
      `<Contents><Key>${escapeXml(key)}</Key><Size>${obj.bytes.byteLength}</Size><ETag>&quot;${obj.etag}&quot;</ETag><LastModified>${new Date(obj.lastModified).toISOString()}</LastModified></Contents>`
    );
    nextToken = key;
  }

  const xml = [
    `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>`,
    `<IsTruncated>${truncated}</IsTruncated>`,
    truncated
      ? `<NextContinuationToken>${escapeXml(nextToken)}</NextContinuationToken>`
      : "",
    ...contents,
    ...[...prefixes].map(
      (p) => `<CommonPrefixes><Prefix>${escapeXml(p)}</Prefix></CommonPrefixes>`
    ),
    "</ListBucketResult>",
  ].join("");

  return new Response(xml, {
    headers: { "content-type": "application/xml" },
    status: 200,
  });
};

/** What PutObject and CreateMultipartUpload read off the request's headers. */
const describedBy = (headers: Headers): FakeS3Upload["object"] => {
  const meta: Record<string, string> = {};

  for (const [name, value] of headers) {
    if (name.startsWith("x-amz-meta-")) {
      meta[name.slice("x-amz-meta-".length)] = value;
    }
  }

  const cacheControl = headers.get("cache-control");

  return {
    ...(cacheControl && { cacheControl }),
    meta,
    type: headers.get("content-type") ?? "application/octet-stream",
  };
};

const listParts = (
  upload: FakeS3Upload,
  params: URLSearchParams,
  perPage: number
): Response => {
  const after = Number(params.get("part-number-marker") ?? 0);

  const rest = [...upload.parts]
    .filter(([partNumber]) => partNumber > after)
    .toSorted(([a], [b]) => a - b);

  const page = rest.slice(0, perPage);

  const parts = page.map(
    ([partNumber, { bytes, etag }]) =>
      `<Part><PartNumber>${partNumber}</PartNumber><LastModified>2026-01-01T00:00:00.000Z</LastModified><ETag>&quot;${etag}&quot;</ETag><Size>${bytes.byteLength}</Size></Part>`
  );

  return new Response(
    `<?xml version="1.0" encoding="UTF-8"?><ListPartsResult><NextPartNumberMarker>${page.at(-1)?.[0] ?? 0}</NextPartNumberMarker><IsTruncated>${rest.length > page.length}</IsTruncated>${parts.join("")}</ListPartsResult>`,
    { status: 200 }
  );
};

/** The bytes a CompleteMultipartUpload body asks for, or why it can't. */
const assembleParts = (
  upload: FakeS3Upload,
  xml: string
): Uint8Array | Response => {
  const chunks: Uint8Array[] = [];
  let last = 0;

  for (const match of xml.matchAll(
    /<Part><PartNumber>(?<part>\d+)<\/PartNumber><ETag>(?<etag>[^<]*)<\/ETag><\/Part>/gu
  )) {
    const partNumber = Number(match.groups?.part);
    const part = upload.parts.get(partNumber);

    if (partNumber <= last) {
      return errorResponse(400, "InvalidPartOrder", "Parts out of order");
    }

    if (!part || unescapeXml(match.groups?.etag ?? "") !== `"${part.etag}"`) {
      return errorResponse(400, "InvalidPart", "No such part");
    }

    last = partNumber;
    chunks.push(part.bytes);
  }

  // Every part but the last has a 5 MiB floor.
  if (chunks.slice(0, -1).some((chunk) => chunk.byteLength < 5 * 1024 ** 2)) {
    return errorResponse(400, "EntityTooSmall", "Part too small");
  }

  return chunks.length > 0
    ? new Uint8Array(Buffer.concat(chunks))
    : errorResponse(400, "MalformedXML", "No parts");
};

export const makeFakeS3 = (bucket = "uploads"): FakeS3 => {
  const store = new Map<string, FakeS3Object>();
  const requests: Request[] = [];
  const uploads = new Map<string, FakeS3Upload>();
  let nextEtag = 0;
  let nextUpload = 0;

  /** Answers UploadPart, ListParts, and Complete/AbortMultipartUpload. */
  const multipart = async (
    request: Request,
    uploadId: string,
    key: string,
    params: URLSearchParams
  ): Promise<Response> => {
    const upload = uploads.get(uploadId);

    if (upload?.key !== key) {
      return errorResponse(
        404,
        "NoSuchUpload",
        "The specified multipart upload does not exist."
      );
    }

    if (request.method === "PUT") {
      const bytes = new Uint8Array(await request.arrayBuffer());
      nextEtag += 1;
      const etag = `part-etag-${nextEtag}`;
      upload.parts.set(Number(params.get("partNumber")), { bytes, etag });

      return new Response(null, {
        headers: { etag: `"${etag}"` },
        status: 200,
      });
    }

    if (request.method === "GET") {
      return listParts(upload, params, fake.partsPerPage);
    }

    if (request.method === "DELETE") {
      uploads.delete(uploadId);

      return new Response(null, { status: 204 });
    }

    const bytes = assembleParts(upload, await request.text());

    if (bytes instanceof Response) {
      return bytes;
    }

    uploads.delete(uploadId);
    nextEtag += 1;
    const etag = `etag-${nextEtag}-${upload.parts.size}`;
    store.set(key, {
      ...upload.object,
      bytes,
      etag,
      lastModified: new Date().toUTCString(),
    });

    return new Response(
      `<CompleteMultipartUploadResult><ETag>&quot;${etag}&quot;</ETag></CompleteMultipartUploadResult>`,
      { status: 200 }
    );
  };

  const fake: FakeS3 = {
    denyAll: false,
    failNextCopyWith200: false,
    // oxlint-disable-next-line sonarjs/cognitive-complexity -- a flat method+path dispatch table; splitting it hides the request routing this fake exists to model
    fetchImpl: (request: Request, path?: string): Promise<Response> => {
      requests.push(request);

      // oxlint-disable-next-line eslint/complexity -- the dispatch table above
      const respond = async (): Promise<Response> => {
        if (fake.denyAll) {
          return errorResponse(403, "AccessDenied", "Access Denied");
        }

        const url = new URL(request.url);
        const pathname = path ?? url.pathname;

        if (pathname !== `/${bucket}` && !pathname.startsWith(`/${bucket}/`)) {
          return errorResponse(404, "NoSuchBucket", "No such bucket");
        }

        const key = decodeURIComponent(pathname.slice(`/${bucket}/`.length));

        if (request.method === "GET" && url.searchParams.has("list-type")) {
          return listResponse(store, url.searchParams);
        }

        if (request.method === "POST" && url.searchParams.has("delete")) {
          return await deleteObjects(store, request);
        }

        if (request.method === "POST" && url.searchParams.has("uploads")) {
          nextUpload += 1;
          // `&` and `/` prove the client decodes the XML and encodes the query.
          const uploadId = `up&${nextUpload}/a`;
          uploads.set(uploadId, {
            key,
            object: describedBy(request.headers),
            parts: new Map(),
          });

          return new Response(
            `<InitiateMultipartUploadResult><UploadId>${escapeXml(uploadId)}</UploadId></InitiateMultipartUploadResult>`,
            { status: 200 }
          );
        }

        const uploadId = url.searchParams.get("uploadId");

        if (uploadId !== null) {
          return await multipart(request, uploadId, key, url.searchParams);
        }

        if (request.method === "PUT") {
          const copySource = request.headers.get("x-amz-copy-source");

          if (copySource) {
            if (fake.failNextCopyWith200) {
              fake.failNextCopyWith200 = false;

              return new Response(
                errorXml("InternalError", "Copy failed mid-flight"),
                { status: 200 }
              );
            }

            // S3 takes the source with or without its leading slash.
            const sourceKey = decodeURIComponent(
              copySource.replace(/^\//u, "").slice(`${bucket}/`.length)
            );

            const source = store.get(sourceKey);

            if (!source) {
              return errorResponse(404, "NoSuchKey", "No such key");
            }

            nextEtag += 1;
            store.set(key, { ...source, etag: `etag-${nextEtag}` });

            return new Response(
              `<CopyObjectResult><ETag>&quot;etag-${nextEtag}&quot;</ETag></CopyObjectResult>`,
              { status: 200 }
            );
          }

          const bytes = new Uint8Array(await request.arrayBuffer());
          nextEtag += 1;
          store.set(key, {
            ...describedBy(request.headers),
            bytes,
            etag: `etag-${nextEtag}`,
            lastModified: new Date().toUTCString(),
          });

          return new Response(null, {
            headers: { etag: `"etag-${nextEtag}"` },
            status: 200,
          });
        }

        if (request.method === "DELETE") {
          store.delete(key);

          return new Response(null, { status: 204 });
        }

        // GET / HEAD on an object.
        const obj = store.get(key);

        if (!obj) {
          return request.method === "HEAD"
            ? new Response(null, { status: 404 })
            : errorResponse(404, "NoSuchKey", "No such key");
        }

        if (request.method === "HEAD") {
          return new Response(null, {
            headers: objectHeaders(obj),
            status: 200,
          });
        }

        const rangeHeader = request.headers.get("range");

        if (rangeHeader) {
          const range = parseRange(rangeHeader, obj.bytes.byteLength);

          if (range && range.start >= obj.bytes.byteLength) {
            return errorResponse(
              416,
              "InvalidRange",
              "The requested range is not satisfiable"
            );
          }

          if (range) {
            const slice = obj.bytes.slice(range.start, range.end + 1);

            return new Response(slice, {
              headers: {
                ...objectHeaders(obj),
                "content-length": String(slice.byteLength),
                "content-range": `bytes ${range.start}-${range.end}/${obj.bytes.byteLength}`,
              },
              status: 206,
            });
          }
        }

        return new Response(new Uint8Array(obj.bytes), {
          headers: objectHeaders(obj),
          status: 200,
        });
      };

      return respond();
    },
    partsPerPage: 1000,
    requests,
    seed: (key, text, type = "text/plain") => {
      nextEtag += 1;
      store.set(key, {
        bytes: new TextEncoder().encode(text),
        etag: `etag-${nextEtag}`,
        lastModified: new Date().toUTCString(),
        meta: {},
        type,
      });
    },
    store,
    uploads,
  };

  return fake;
};
