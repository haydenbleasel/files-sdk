// A fetch-based S3 protocol client signed with aws4fetch (~2.5 KB gzipped)
// instead of `@aws-sdk/client-s3` (~500 KB+). Built for edge runtimes
// (Cloudflare Workers, Deno Deploy, browsers) where the AWS SDK's bundle
// weight defeats the point of web-standard tooling — see issue #76.
//
// Coverage vs the aws-sdk path: the full required `Adapter` surface plus
// `signedUploadUrl`. Deliberately absent — each needs the S3 multipart/batch
// XML surface or a policy signer this client doesn't carry:
// - `resumableUpload` / `multipart` uploads (CreateMultipartUpload et al.):
//   `upload()` buffers streams and issues a single PUT. (The multipart API
//   appears only in `copy()`, for a source over CopyObject's 5 GiB ceiling,
//   where it moves no bytes through this process.)
// - `deleteMany` (DeleteObjects needs a Content-MD5 the Web Crypto API can't
//   produce): the SDK's bounded-concurrency `delete()` fan-out applies.
// - presigned POST policies (`signedUploadUrl` with `maxSize` fails closed).

import { AwsClient } from "aws4fetch";

import type {
  Adapter,
  DownloadOptions,
  FileInfo,
  ListOptions,
  ListResult,
  OperationOptions,
  SignUploadOptions,
  SignedUpload,
  UrlOptions,
} from "../index.js";
import {
  S3_MAX_COPY_OBJECT_SIZE,
  SIGV4_MAX_EXPIRES_IN,
  assertHeaderSafeUploadOptions,
  assertSigV4ExpiresIn,
  copyParts,
  isAwsHost,
  isUnsatisfiableRange,
  mayBeCopySizeRefusal,
} from "../s3/shared.js";
import {
  DEFAULT_URL_EXPIRES_IN,
  collectStream,
  existsByProbe,
  httpRangeHeader,
  isMultipartRequested,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  resolveUrlStrategy,
} from "./core.js";
import { FilesError } from "./errors.js";
import type { EventCapability } from "./events.js";
import { inferTypeFromName } from "./mime.js";
import { createStoredFile } from "./stored-file.js";

export interface S3FetchAdapterOptions {
  /** Bucket name. All operations are scoped to it. */
  bucket: string;
  /**
   * The notification format the wrapping adapter's provider sends. Defaults
   * to S3's for an AWS endpoint and none otherwise.
   */
  events?: EventCapability | false;
  /**
   * Service endpoint origin, e.g. `https://ACCOUNT.r2.cloudflarestorage.com`
   * or `https://s3.us-east-1.amazonaws.com`. Only the origin is used — any
   * path component is dropped.
   */
  endpoint: string;
  /** SigV4 signing region. Defaults to `us-east-1`; R2 uses `auto`. */
  region?: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /**
   * Use path-style addressing (`https://endpoint/bucket/key`) instead of the
   * default virtual-hosted style (`https://bucket.endpoint/key`).
   */
  forcePathStyle?: boolean;
  /** See {@link import("../s3/index.js").S3AdapterOptions.publicBaseUrl}. */
  publicBaseUrl?: string;
  /** Default expiry, in seconds, for presigned `url()`s. Defaults to 3600. */
  defaultUrlExpiresIn?: number;
  /** Fallback message for unclassified provider errors, e.g. `"R2 error"`. */
  providerLabel?: string;
  /** Adapter `name` to report, e.g. `"r2-http-fetch"`. */
  name?: string;
  /**
   * Override the `fetch` implementation used for every request — for tests,
   * or runtimes that hand out a bound/instrumented fetch. Defaults to
   * `globalThis.fetch`.
   */
  fetch?: (request: Request) => Promise<Response>;
}

export type S3FetchAdapter = Adapter<AwsClient> & { readonly bucket: string };

const DEFAULT_CONTENT_TYPE = "application/octet-stream";
const METADATA_HEADER_PREFIX = "x-amz-meta-";

// The object headers CopyObject carries to the copy, besides user metadata,
// which a multipart copy has to set on CreateMultipartUpload itself.
const COPIED_OBJECT_HEADERS: ReadonlySet<string> = new Set([
  "cache-control",
  "content-disposition",
  "content-encoding",
  "content-language",
  "content-type",
  "expires",
]);

const S3_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "NoSuchKey",
  "NotFound",
]);

// An expired or malformed session token is a 400, not a 403, so it needs
// its code here to be `Unauthorized` rather than a retried Provider error.
const S3_UNAUTH_CODES: ReadonlySet<string> = new Set([
  "AccessDenied",
  "ExpiredToken",
  "InvalidAccessKeyId",
  "InvalidToken",
  "SignatureDoesNotMatch",
]);

const S3_CONFLICT_CODES: ReadonlySet<string> = new Set(["PreconditionFailed"]);

// S3's GetObject `NoSuchKey` text, reused for a bodyless 404.
const S3_KEY_NOT_FOUND_MESSAGE = "The specified key does not exist.";

const stripEtag = (etag: string | undefined): string | undefined => {
  if (!etag) {
    return;
  }

  return etag.replaceAll(/^"+|"+$/gu, "");
};

// S3 XML is flat and predictable, so a handful of literal regexes stand in
// for a real XML parser (which edge runtimes don't ship anyway).
const XML_CODE_RE = /<Code>(?<value>[^<]*)<\/Code>/u;
const XML_MESSAGE_RE = /<Message>(?<value>[^<]*)<\/Message>/u;
const XML_CONTENTS_RE = /<Contents>(?<block>[\s\S]*?)<\/Contents>/gu;

const XML_COMMON_PREFIX_RE =
  /<CommonPrefixes>\s*<Prefix>(?<value>[^<]*)<\/Prefix>\s*<\/CommonPrefixes>/gu;

const XML_KEY_RE = /<Key>(?<value>[^<]*)<\/Key>/u;
const XML_SIZE_RE = /<Size>(?<value>[^<]*)<\/Size>/u;
const XML_ETAG_RE = /<ETag>(?<value>[^<]*)<\/ETag>/u;
const XML_LAST_MODIFIED_RE = /<LastModified>(?<value>[^<]*)<\/LastModified>/u;
const XML_IS_TRUNCATED_RE = /<IsTruncated>true<\/IsTruncated>/u;

const XML_NEXT_TOKEN_RE =
  /<NextContinuationToken>(?<value>[^<]*)<\/NextContinuationToken>/u;

const XML_ERROR_RE = /<Error>/u;
const XML_UPLOAD_ID_RE = /<UploadId>(?<value>[^<]*)<\/UploadId>/u;

const XML_ENTITY_RE =
  /&(?:amp|lt|gt|quot|apos|#(?<decimal>\d+)|#x(?<hex>[\dA-Fa-f]+));/gu;

const XML_NAMED_ENTITIES = new Map([
  ["&amp;", "&"],
  ["&apos;", "'"],
  ["&gt;", ">"],
  ["&lt;", "<"],
  ["&quot;", '"'],
]);

/** Decode the XML character entities S3 escapes into list-response text. */
const decodeXmlText = (text: string): string =>
  text.replaceAll(XML_ENTITY_RE, (entity, decimal, hex) => {
    if (decimal) {
      return String.fromCodePoint(Number(decimal));
    }

    if (hex) {
      return String.fromCodePoint(Number.parseInt(hex, 16));
    }

    return XML_NAMED_ENTITIES.get(entity) ?? entity;
  });

const parseTimestamp = (value: string | null): number | undefined => {
  if (!value) {
    return;
  }

  const parsed = Date.parse(value);

  return Number.isNaN(parsed) ? undefined : parsed;
};

/**
 * Read a response body as text, tolerating unreadable bodies. Also serves as
 * the polite drain for bodies we don't need — leaving them unread can hold
 * the connection open on some runtimes.
 */
const drainText = async (res: Response): Promise<string> => {
  try {
    return await res.text();
  } catch {
    return "";
  }
};

// The codings a runtime's `fetch` undoes before the caller sees a byte. Which
// of them it knows varies (zstd is recent), so all count as decoded.
const DECODED_CODINGS: ReadonlySet<string> = new Set([
  "br",
  "deflate",
  "gzip",
  "x-gzip",
  "zstd",
]);

/** The `Content-Encoding` `fetch` decodes this response from, if any. */
const decodedEncoding = (headers: Headers): string | undefined => {
  const encoding = headers.get("content-encoding") ?? "";

  return encoding
    .split(",")
    .some((coding) => DECODED_CODINGS.has(coding.trim().toLowerCase()))
    ? encoding
    : undefined;
};

/** Let go of a body nobody will read. One that fails to decode rejects here. */
const discardBody = async (res: Response): Promise<void> => {
  try {
    await res.body?.cancel();
  } catch {
    // The caller is already failing with a better error.
  }
};

const encodeKey = (key: string): string =>
  key
    .split("/")
    .map((segment) => {
      if (segment === "." || segment === "..") {
        // WHATWG `URL` — inside both aws4fetch's signer and `fetch` itself —
        // collapses `.`/`..` path segments (even percent-encoded ones), so the
        // request would be signed and sent for a *different*, normalized key,
        // and `..` can escape the bucket under path-style addressing. No
        // encoding survives normalization; fail closed instead.
        throw new FilesError(
          "Invalid",
          `key contains a "${segment}" path segment, which the fetch client cannot address — URL normalization would silently target a different key. Rename the key, or use the aws-sdk client on a runtime where it runs (it needs a DOMParser, which Cloudflare Workers lack).`
        );
      }

      return encodeURIComponent(segment);
    })
    .join("/");

interface ListEntry {
  key: string;
  size: number;
  etag?: string;
  lastModified?: number;
}

/** Pull one object's fields out of a ListObjectsV2 `<Contents>` block. */
const parseListEntry = (block: string): ListEntry | null => {
  const rawKey = XML_KEY_RE.exec(block)?.groups?.value;

  if (rawKey === undefined) {
    return null;
  }

  const etag = stripEtag(
    decodeXmlText(XML_ETAG_RE.exec(block)?.groups?.value ?? "")
  );

  const lastModified = parseTimestamp(
    XML_LAST_MODIFIED_RE.exec(block)?.groups?.value ?? null
  );

  return {
    key: decodeXmlText(rawKey),
    size: Number(XML_SIZE_RE.exec(block)?.groups?.value ?? 0),
    ...(etag && { etag }),
    ...(lastModified !== undefined && { lastModified }),
  };
};

/** Build the signed ListObjectsV2 request URL for a page. */
const listQueryUrl = (baseUrl: string, listOpts?: ListOptions): string => {
  // Path-style resolves to `/bucket`, virtual-hosted to `/` — both the
  // canonical ListObjectsV2 request paths for their addressing style.
  const url = new URL(baseUrl);
  url.searchParams.set("list-type", "2");

  if (listOpts?.prefix) {
    url.searchParams.set("prefix", listOpts.prefix);
  }

  if (listOpts?.limit !== undefined) {
    url.searchParams.set("max-keys", String(listOpts.limit));
  }

  if (listOpts?.cursor) {
    url.searchParams.set("continuation-token", listOpts.cursor);
  }

  if (listOpts?.delimiter) {
    url.searchParams.set("delimiter", listOpts.delimiter);
  }

  return url.toString();
};

const responseMeta = (key: string, headers: Headers): FileInfo => {
  let metadata: Record<string, string> | undefined;

  for (const [name, value] of headers) {
    if (name.startsWith(METADATA_HEADER_PREFIX)) {
      metadata ??= {};
      metadata[name.slice(METADATA_HEADER_PREFIX.length)] = value;
    }
  }

  const etag = stripEtag(headers.get("etag") ?? undefined);
  const lastModified = parseTimestamp(headers.get("last-modified"));

  return {
    contentType: headers.get("content-type") ?? DEFAULT_CONTENT_TYPE,
    key,
    size: Number(headers.get("content-length") ?? 0),
    ...(etag && { etag }),
    ...(lastModified !== undefined && { lastModified }),
    ...(metadata && { metadata }),
  };
};

// oxlint-disable-next-line sonarjs/cognitive-complexity -- a linear sequence of small per-op closures over one shared signer; splitting them apart would separate each op from the config it closes over
export const s3FetchAdapter = (opts: S3FetchAdapterOptions): S3FetchAdapter => {
  const { bucket } = opts;
  const providerLabel = opts.providerLabel ?? "S3 error";

  const defaultUrlExpiresIn =
    opts.defaultUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  const { publicBaseUrl } = opts;

  const fetchImpl =
    opts.fetch ?? ((request: Request) => globalThis.fetch(request));

  const client = new AwsClient({
    accessKeyId: opts.accessKeyId,
    region: opts.region ?? "us-east-1",
    // Retries belong to the SDK's own `retries` operation option — a second
    // layer here would multiply attempts and stretch failure latency.
    retries: 0,
    secretAccessKey: opts.secretAccessKey,
    service: "s3",
    ...(opts.sessionToken && { sessionToken: opts.sessionToken }),
  });

  const endpointUrl = new URL(opts.endpoint);

  const baseUrl = opts.forcePathStyle
    ? `${endpointUrl.origin}/${encodeURIComponent(bucket)}`
    : `${endpointUrl.protocol}//${bucket}.${endpointUrl.host}`;

  const objectUrl = (key: string): string => `${baseUrl}/${encodeKey(key)}`;

  const mapError = makeErrorMapper({
    codes: {
      conflict: S3_CONFLICT_CODES,
      notFound: S3_NOT_FOUND_CODES,
      unauthorized: S3_UNAUTH_CODES,
    },
    // SAFETY: `extract` only reads three optional fields off whatever was
    // thrown — the `{ code, message, status }` triple `errorFromXml` builds,
    // or a transport `Error` whose `message` is the one field present — so a
    // value lacking them yields the empty extract rather than a wrong one.
    extract: (cause) =>
      cause as { code?: string; status?: number; message?: string },
    providerLabel,
  });

  // A NoSuchBucket under virtual-hosted addressing is usually a routing
  // mistake, not a missing bucket: services without per-bucket DNS (MinIO,
  // LocalStack, most self-hosted gateways) read the first path segment as the
  // bucket name, so the "missing" bucket is the key's first folder and the
  // bare message sends people hunting the wrong thing (#155).
  const ADDRESSING_HINT =
    " Requests use virtual-hosted addressing (`https://<bucket>.<host>/<key>`); if the service has no per-bucket DNS (MinIO, LocalStack, most self-hosted gateways), pass `forcePathStyle: true`.";

  const withAddressingHint = (code: string, message: string): string =>
    code === "NoSuchBucket" && !opts.forcePathStyle
      ? `${message}${ADDRESSING_HINT}`
      : message;

  const errorMessage = (
    code: string | undefined,
    message: string | undefined,
    status: number
  ): string | undefined => {
    if (message) {
      return code ? withAddressingHint(code, message) : message;
    }

    // A bodyless 404 — every HEAD (`head()`, `exists()`) — reads like the
    // `NoSuchKey` body S3 sends a GetObject, so a missing key gets the same
    // message whichever call found it (the aws-sdk engine matches).
    return status === 404 && (!code || S3_NOT_FOUND_CODES.has(code))
      ? S3_KEY_NOT_FOUND_MESSAGE
      : undefined;
  };

  const errorFromXml = (xml: string, status: number): FilesError => {
    const rawCode = XML_CODE_RE.exec(xml)?.groups?.value;
    const rawMessage = XML_MESSAGE_RE.exec(xml)?.groups?.value;
    const code = rawCode && decodeXmlText(rawCode);

    const message = errorMessage(
      code || undefined,
      rawMessage && decodeXmlText(rawMessage),
      status
    );

    const extracted = {
      ...(code && { code }),
      ...(message && { message }),
      status,
    };

    // 416: the range starts past the end of the object. A provider answer,
    // so still `Provider`, but reissuing it can only fail the same way.
    if (isUnsatisfiableRange(code || undefined, status)) {
      return new FilesError("Provider", message ?? providerLabel, extracted, {
        permanent: true,
      });
    }

    return mapError(extracted);
  };

  const errorFromResponse = async (res: Response): Promise<FilesError> =>
    errorFromXml(await drainText(res), res.status);

  /**
   * Run a step whose failures should surface as mapped `FilesError`s — body
   * reads that can die mid-stream, and signing. `send()` wraps only the
   * dispatch; anything after it that touches the wire goes through here.
   */
  const mapped = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      throw mapError(error);
    }
  };

  const send = async (
    method: string,
    url: string,
    init: {
      body?: Uint8Array;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {}
  ): Promise<Response> => {
    try {
      // SAFETY: request bodies are `Uint8Array`s produced by `normalizeBody`
      // (encoded strings, copied views, `Blob#arrayBuffer`) — always plain
      // `ArrayBuffer`-backed, which is all DOM's `BodyInit` pins down.
      const request = await client.sign(url, {
        method,
        ...(init.body !== undefined && { body: init.body as BodyInit }),
        ...(init.headers && { headers: init.headers }),
        ...(init.signal && { signal: init.signal }),
      });

      return await fetchImpl(request);
    } catch (error) {
      throw mapError(error);
    }
  };

  const headResponse = async (
    key: string,
    operationOpts?: OperationOptions
  ): Promise<Response> => {
    const res = await send("HEAD", objectUrl(key), {
      ...(operationOpts?.signal && { signal: operationOpts.signal }),
    });

    if (!res.ok) {
      // A HEAD response has no body to read an error code from — the HTTP
      // status alone drives classification (404 → NotFound, 403 → Unauthorized).
      throw errorFromXml("", res.status);
    }

    return res;
  };

  const presign = async (
    method: string,
    key: string,
    expiresIn: number,
    extras: {
      query?: Record<string, string>;
      headers?: Record<string, string>;
    }
  ): Promise<string> => {
    // Covers a per-call `expiresIn` and `defaultUrlExpiresIn` alike.
    assertSigV4ExpiresIn(providerLabel, expiresIn);
    const url = new URL(objectUrl(key));
    url.searchParams.set("X-Amz-Expires", String(expiresIn));

    for (const [name, value] of Object.entries(extras.query ?? {})) {
      url.searchParams.set(name, value);
    }

    const request = await mapped(() =>
      client.sign(url.toString(), {
        method,
        ...(extras.headers && { headers: extras.headers }),
        // `allHeaders` opts `content-type` into the signed-header set (aws4fetch
        // skips it by default), which is what makes a presigned PUT actually
        // *enforce* the content type rather than merely suggest it.
        aws: { allHeaders: true, signQuery: true },
      })
    );

    return request.url;
  };

  // The same AWS test the aws-sdk engine applies to its endpoint.
  const awsHost = isAwsHost(endpointUrl.hostname);

  // CopySource must be URL-encoded, mirroring the s3 adapter.
  const copySource = (from: string): string =>
    `/${encodeURIComponent(bucket)}/${encodeKey(from)}`;

  /**
   * Read a write step's response: a non-2xx status, or a 200 whose body is an
   * `<Error>` (CopyObject, UploadPartCopy, and CompleteMultipartUpload stream
   * whitespace while they work and report a late failure that way), throws.
   * Returns the body otherwise.
   */
  const readWriteResult = async (res: Response): Promise<string> => {
    const xml = await drainText(res);

    if (!res.ok || XML_ERROR_RE.test(xml)) {
      throw errorFromXml(xml, res.status);
    }

    return xml;
  };

  /**
   * After a failed CopyObject: the source's HEAD headers when the failure was
   * S3 refusing a source over CopyObject's 5 GiB ceiling, else `undefined`
   * (the original error stands). The refusal's code is ambiguous, so the HEAD
   * confirms the size; it runs only on that failure path.
   */
  const oversizedCopySource = async (
    from: string,
    failure: { code: string | undefined; status: number },
    operationOpts: OperationOptions | undefined
  ): Promise<Headers | undefined> => {
    if (!mayBeCopySizeRefusal(failure.code, failure.status)) {
      return;
    }

    let headers: Headers;

    try {
      ({ headers } = await headResponse(from, operationOpts));
    } catch {
      return;
    }

    return Number(headers.get("content-length") ?? 0) > S3_MAX_COPY_OBJECT_SIZE
      ? headers
      : undefined;
  };

  /**
   * Copy a source over CopyObject's 5 GiB ceiling with S3's multipart copy,
   * as the aws-sdk engine does: CreateMultipartUpload carrying the headers
   * and user metadata CopyObject would have copied, one UploadPartCopy per
   * range, CompleteMultipartUpload. On an AWS endpoint every part is pinned
   * to the HEAD's ETag, so a source overwritten mid-copy fails as `Conflict`
   * instead of splicing two versions. Any failure aborts the upload.
   */
  const multipartCopy = async (
    from: string,
    to: string,
    source: Headers,
    operationOpts: OperationOptions | undefined
  ): Promise<void> => {
    const signalInit = operationOpts?.signal
      ? { signal: operationOpts.signal }
      : {};

    const carried: Record<string, string> = {};

    for (const [name, value] of source) {
      if (
        COPIED_OBJECT_HEADERS.has(name) ||
        name.startsWith(METADATA_HEADER_PREFIX)
      ) {
        carried[name] = value;
      }
    }

    const created = await readWriteResult(
      await send("POST", `${objectUrl(to)}?uploads`, {
        headers: carried,
        ...signalInit,
      })
    );

    const rawUploadId = XML_UPLOAD_ID_RE.exec(created)?.groups?.value;

    if (!rawUploadId) {
      throw new FilesError(
        "Provider",
        `${providerLabel}: CreateMultipartUpload returned no UploadId for the multipart copy`
      );
    }

    const uploadQuery = `uploadId=${encodeURIComponent(decodeXmlText(rawUploadId))}`;
    const sourceEtag = source.get("etag");

    const pin =
      awsHost && sourceEtag
        ? { "x-amz-copy-source-if-match": sourceEtag }
        : undefined;

    try {
      const parts: string[] = [];

      for (const part of copyParts(Number(source.get("content-length")))) {
        // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- sequential part copies, so a failure stops the copy and the abort below leaves no part in flight
        const result = await send(
          "PUT",
          `${objectUrl(to)}?partNumber=${part.partNumber}&${uploadQuery}`,
          {
            headers: {
              "x-amz-copy-source": copySource(from),
              "x-amz-copy-source-range": `bytes=${part.start}-${part.end}`,
              ...pin,
            },
            ...signalInit,
          }
        );

        // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- part of the sequential part copy above
        const xml = await readWriteResult(result);
        // Still XML-escaped, which is exactly how it goes back below.
        const etag = XML_ETAG_RE.exec(xml)?.groups?.value;

        if (!etag) {
          throw new FilesError(
            "Provider",
            `${providerLabel}: UploadPartCopy returned no ETag for part ${part.partNumber}`
          );
        }

        parts.push(
          `<Part><PartNumber>${part.partNumber}</PartNumber><ETag>${etag}</ETag></Part>`
        );
      }

      await readWriteResult(
        await send("POST", `${objectUrl(to)}?${uploadQuery}`, {
          body: new TextEncoder().encode(
            `<CompleteMultipartUpload>${parts.join("")}</CompleteMultipartUpload>`
          ),
          headers: { "content-type": "application/xml" },
          ...signalInit,
        })
      );
    } catch (error) {
      try {
        await drainText(
          await send("DELETE", `${objectUrl(to)}?${uploadQuery}`)
        );
      } catch {
        // Best-effort: the copy's own failure is the one to report, and an
        // unaborted upload is reclaimed by the bucket's lifecycle rules.
      }

      throw error;
    }
  };

  return {
    bucket,
    // No `uploadProgress`: bodies go up as one buffered PUT with no native
    // progress hook, so the Files wrapper reports progress generically.
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      // AWS S3 sends S3 `Records[]` notifications; an S3-compatible endpoint
      // (R2, MinIO, RustFS on this engine) is declared by its wrapper.
      events: opts.events ?? (awsHost ? { format: "s3" } : false),
      metadata: true,
      // A plain `url(key)` returns the permanent `publicBaseUrl` link when one
      // is configured; an explicit `expiresIn` still signs.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // `copy()` issues a CopyObject — server-side, no body round-trip.
      serverSideCopy: true,
      // A presigned PUT with `content-type` in the signed headers, so the type
      // is enforced. `maxSize` needs a presigned POST policy, which this
      // engine doesn't implement — `signedUploadUrl()` throws on it.
      signedUpload: {
        contentType: true,
        maxExpiresIn: SIGV4_MAX_EXPIRES_IN,
        maxSize: false,
        supported: true,
      },
      // SigV4 caps presigned lifetimes at one week; `presign()` throws above it.
      // `responseContentDisposition` is signed in as `response-content-disposition`
      // and `responseContentType` as `response-content-type`.
      signedUrl: {
        contentType: true,
        disposition: true,
        expiry: "exact",
        maxExpiresIn: SIGV4_MAX_EXPIRES_IN,
        supported: true,
      },
    },
    async copy(from, to, operationOpts) {
      const res = await send("PUT", objectUrl(to), {
        headers: { "x-amz-copy-source": copySource(from) },
        ...(operationOpts?.signal && { signal: operationOpts.signal }),
      });

      if (!res.ok) {
        // CopyObject copies at most 5 GiB; past that, S3 needs the multipart
        // copy API, which keeps the copy server-side.
        const xml = await drainText(res);
        const rawCode = XML_CODE_RE.exec(xml)?.groups?.value;

        const source = await oversizedCopySource(
          from,
          { code: rawCode && decodeXmlText(rawCode), status: res.status },
          operationOpts
        );

        if (!source) {
          throw errorFromXml(xml, res.status);
        }

        await multipartCopy(from, to, source, operationOpts);

        return;
      }

      // CopyObject can fail *after* returning 200 — S3 streams whitespace
      // while copying and reports late failures as an <Error> body. Always
      // read the body and check.
      await readWriteResult(res);
    },
    async delete(key, operationOpts) {
      const res = await send("DELETE", objectUrl(key), {
        ...(operationOpts?.signal && { signal: operationOpts.signal }),
      });

      // S3 DeleteObject is idempotent: a missing key still returns 204.
      if (!res.ok) {
        throw await errorFromResponse(res);
      }

      await drainText(res);
    },
    async download(key, downloadOpts?: DownloadOptions) {
      const res = await send("GET", objectUrl(key), {
        ...(downloadOpts?.range && {
          headers: { Range: httpRangeHeader(downloadOpts.range) },
        }),
        ...(downloadOpts?.signal && { signal: downloadOpts.signal }),
      });

      if (!res.ok) {
        throw await errorFromResponse(res);
      }

      const encoding = decodedEncoding(res.headers);

      // The range selects stored (compressed) bytes, but `fetch` decodes the
      // slice on its own: garbage, an error, or silently nothing.
      if (encoding !== undefined && downloadOpts?.range) {
        await discardBody(res);

        throw new FilesError(
          "Unsupported",
          `the fetch client can't read a byte range of ${JSON.stringify(key)}: it is stored with Content-Encoding "${encoding}", which fetch() decodes on its own, and a slice of it can't be decoded. Download the whole object, or use the aws-sdk client, which returns the stored bytes.`
        );
      }

      const meta = {
        ...responseMeta(key, res.headers),
        // `Content-Length` counts the stored bytes, not the decoded ones the
        // caller gets, whose number isn't known until they are read.
        ...(encoding !== undefined && { size: 0 }),
      };

      if (downloadOpts?.as === "stream") {
        const stream = res.body;

        // A 200/206 always carries a body; the null branch is type-narrowing
        // for runtimes that model bodyless responses.
        return createStoredFile(
          meta,
          stream
            ? { factory: () => stream, kind: "stream" }
            : { data: new Uint8Array(), kind: "buffer" }
        );
      }

      const bytes = new Uint8Array(await mapped(() => res.arrayBuffer()));

      // Prefer the real byte length over Content-Length so the size surfaced
      // always matches the bytes the caller can read.
      return createStoredFile(
        { ...meta, size: bytes.byteLength },
        { data: bytes, kind: "buffer" }
      );
    },
    exists(key, operationOpts) {
      return existsByProbe(() => headResponse(key, operationOpts), mapError);
    },
    async head(key, operationOpts) {
      const res = await headResponse(key, operationOpts);

      return responseMeta(key, res.headers);
    },
    async list(listOpts?: ListOptions): Promise<ListResult> {
      const res = await send("GET", listQueryUrl(baseUrl, listOpts), {
        ...(listOpts?.signal && { signal: listOpts.signal }),
      });

      if (!res.ok) {
        throw await errorFromResponse(res);
      }

      const xml = await mapped(() => res.text());
      const items: FileInfo[] = [];

      for (const match of xml.matchAll(XML_CONTENTS_RE)) {
        const entry = parseListEntry(match.groups?.block ?? "");

        if (!entry) {
          continue;
        }

        // A list response carries no `Content-Type`, so approximate it from
        // the key rather than labelling every object as a binary blob.
        // Unknown extensions still fall back to `DEFAULT_CONTENT_TYPE`.
        items.push({ ...entry, contentType: inferTypeFromName(entry.key) });
      }

      const prefixes = [...xml.matchAll(XML_COMMON_PREFIX_RE)].map((match) =>
        decodeXmlText(match.groups?.value ?? "")
      );

      const nextToken = XML_NEXT_TOKEN_RE.exec(xml)?.groups?.value;

      return {
        cursor:
          XML_IS_TRUNCATED_RE.test(xml) && nextToken
            ? decodeXmlText(nextToken)
            : undefined,
        items,
        ...(prefixes.length && { prefixes }),
      };
    },
    name: opts.name ?? "s3-fetch",
    raw: client,
    async signedUploadUrl(key, signOpts: SignUploadOptions) {
      if (signOpts.maxSize !== undefined) {
        // `Unsupported`: enforcing maxSize needs a presigned POST policy,
        // which this client deliberately doesn't implement — retrying can't
        // help.
        throw new FilesError(
          "Unsupported",
          `${providerLabel}: \`maxSize\` requires a presigned POST policy, which the fetch client does not implement. Enforce the limit at your application gateway before issuing the URL, or use the aws-sdk client on a runtime where it runs (it needs a DOMParser, which Cloudflare Workers lack).`
        );
      }

      // A size floor needs the same POST policy (`content-length-range`); a
      // presigned PUT has no size condition. `0` asks for nothing.
      if (signOpts.minSize !== undefined && signOpts.minSize > 0) {
        throw new FilesError(
          "Unsupported",
          `${providerLabel}: \`minSize\` requires a presigned POST policy, which the fetch client does not implement, so a presigned PUT would accept an upload of any size. Reject small uploads at your application gateway, or omit \`minSize\`.`
        );
      }

      // The URL signs `content-type` as a header, which the uploader must
      // then send byte-for-byte.
      assertHeaderSafeUploadOptions(providerLabel, {
        contentType: signOpts.contentType,
      });

      const url = await presign("PUT", key, signOpts.expiresIn, {
        ...(signOpts.contentType && {
          headers: { "content-type": signOpts.contentType },
        }),
      });

      return {
        headers: signOpts.contentType
          ? { "Content-Type": signOpts.contentType }
          : undefined,
        method: "PUT",
        url,
      } satisfies SignedUpload;
    },
    async upload(key, body, uploadOpts) {
      if (isMultipartRequested(uploadOpts?.multipart)) {
        // `Unsupported`: fail loudly instead of silently buffering what the
        // caller asked to chunk — a single PUT caps at 5 GB and buffering a
        // body that size is exactly what multipart exists to avoid.
        throw new FilesError(
          "Unsupported",
          `${providerLabel}: multipart uploads are not supported by the fetch client (bodies go up as a single PUT). Use the aws-sdk client on a runtime where it runs (it needs a DOMParser, which Cloudflare Workers lack), or upload in a single request under the 5 GB PUT cap.`
        );
      }

      assertHeaderSafeUploadOptions(providerLabel, uploadOpts);

      const { data, contentType } = await normalizeBody(
        body,
        uploadOpts?.contentType
      );

      // Streams are buffered: a single SigV4 PUT needs a Content-Length up
      // front, and the multipart API this would otherwise chunk through is
      // aws-sdk-client territory.
      const bytes =
        data instanceof ReadableStream ? await collectStream(data) : data;

      const metadataHeaders = Object.fromEntries(
        Object.entries(uploadOpts?.metadata ?? {}).map(([name, value]) => [
          `${METADATA_HEADER_PREFIX}${name}`,
          value,
        ])
      );

      const res = await send("PUT", objectUrl(key), {
        body: bytes,
        headers: {
          "content-type": contentType,
          ...(uploadOpts?.cacheControl && {
            "cache-control": uploadOpts.cacheControl,
          }),
          ...metadataHeaders,
        },
        ...(uploadOpts?.signal && { signal: uploadOpts.signal }),
      });

      if (!res.ok) {
        throw await errorFromResponse(res);
      }

      await drainText(res);
      const etag = stripEtag(res.headers.get("etag") ?? undefined);

      return {
        contentType,
        key,
        size: bytes.byteLength,
        ...(etag && { etag }),
      };
    },
    url(key, urlOpts?: UrlOptions): Promise<string> {
      const strategy = resolveUrlStrategy({
        expiresIn: urlOpts?.expiresIn,
        publicBaseUrl,
        ...(urlOpts?.responseContentDisposition && {
          responseContentDisposition: urlOpts.responseContentDisposition,
        }),
        responseContentType: urlOpts?.responseContentType,
      });

      if (strategy === "public" && publicBaseUrl) {
        return Promise.resolve(joinPublicUrl(publicBaseUrl, key));
      }

      const query = {
        ...(urlOpts?.responseContentDisposition && {
          "response-content-disposition": urlOpts.responseContentDisposition,
        }),
        ...(urlOpts?.responseContentType && {
          "response-content-type": urlOpts.responseContentType,
        }),
      };

      return presign("GET", key, urlOpts?.expiresIn ?? defaultUrlExpiresIn, {
        query,
      });
    },
  };
};
