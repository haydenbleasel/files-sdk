// A fetch-based S3 protocol client signed with aws4fetch (~2.5 KB gzipped)
// instead of `@aws-sdk/client-s3` (~500 KB+). Built for edge runtimes
// (Cloudflare Workers, Deno Deploy, browsers) where the AWS SDK's bundle
// weight defeats the point of web-standard tooling — see issue #76.
//
// Coverage vs the aws-sdk path: the full required `Adapter` surface plus
// `signedUploadUrl` and `resumableUpload` (`upload({ control })`, over S3's
// multipart API). Deliberately absent:
// - the `multipart` flag without a `control`: the aws-sdk engine hands it to
//   `@aws-sdk/lib-storage`, which also chunks streams of unknown length. Here
//   a plain `upload()` buffers streams and issues a single PUT.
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
  PartMeta,
  PartsResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  SignUploadOptions,
  SignedUpload,
  UploadResult,
  UrlOptions,
} from "../index.js";
import {
  S3_MAX_COPY_OBJECT_SIZE,
  SIGV4_MAX_EXPIRES_IN,
  assertHeaderSafeUploadOptions,
  assertHostSafe,
  assertSigV4ExpiresIn,
  copyParts,
  fitPartSizeToTotal,
  isAwsHost,
  mayBeCopySizeRefusal,
  requireS3Session,
  resolveResumablePartSize,
} from "../s3/shared.js";
import {
  collectStream,
  DEFAULT_CONTENT_TYPE,
  DEFAULT_URL_EXPIRES_IN,
  existsByProbe,
  httpRangeHeader,
  isMultipartRequested,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  resolveUrlStrategy,
  stripEtag,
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

// The closing tags: a body cut off partway through still has the opening one.
const XML_COMPLETE_RESULT_RE = /<\/CompleteMultipartUploadResult>/u;
const XML_COPY_RESULT_RE = /<\/CopyObjectResult>/u;
const XML_PART_RE = /<Part>(?<block>[\s\S]*?)<\/Part>/gu;
const XML_PART_NUMBER_RE = /<PartNumber>(?<value>\d+)<\/PartNumber>/u;

const XML_NEXT_PART_MARKER_RE =
  /<NextPartNumberMarker>(?<value>\d+)<\/NextPartNumberMarker>/u;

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

/** Escape text for an XML request body. */
const encodeXmlText = (text: string): string =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** User metadata as the `x-amz-meta-*` headers that carry it. */
const metadataHeaders = (
  metadata: Record<string, string> | undefined
): Record<string, string> =>
  Object.fromEntries(
    Object.entries(metadata ?? {}).map(([name, value]) => [
      `${METADATA_HEADER_PREFIX}${name}`,
      value,
    ])
  );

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

/** Pull the uploaded parts out of a ListParts response. */
const parseParts = (xml: string): PartMeta[] =>
  [...xml.matchAll(XML_PART_RE)].flatMap((match) => {
    const block = match.groups?.block ?? "";
    const partNumber = XML_PART_NUMBER_RE.exec(block)?.groups?.value;
    const etag = XML_ETAG_RE.exec(block)?.groups?.value;

    // A part that can't be named in CompleteMultipartUpload is no use to a
    // resume: leave it out, and it is uploaded again.
    return partNumber && etag
      ? [
          {
            etag: decodeXmlText(etag),
            partNumber: Number(partNumber),
            size: Number(XML_SIZE_RE.exec(block)?.groups?.value ?? 0),
          },
        ]
      : [];
  });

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

  if (!opts.forcePathStyle) {
    assertHostSafe(providerLabel, "bucket", bucket);
  }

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
      // (encoded strings, copied views, `Blob#arrayBuffer`), encoded XML, or a
      // resumable upload's slices of the caller's body: `ArrayBuffer`-backed,
      // which is all DOM's `BodyInit` pins down.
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
   * So does a 2xx whose body can't be read: the outcome was in it. Returns the
   * body otherwise.
   */
  const readWriteResult = async (res: Response): Promise<string> => {
    const xml = res.ok ? await mapped(() => res.text()) : await drainText(res);

    if (!res.ok || XML_ERROR_RE.test(xml)) {
      throw errorFromXml(xml, res.status);
    }

    return xml;
  };

  const multipartUrl = (key: string, uploadId: string): string =>
    `${objectUrl(key)}?uploadId=${encodeURIComponent(uploadId)}`;

  /** CreateMultipartUpload: open a session on `key`, returning its UploadId. */
  const createMultipart = async (
    key: string,
    headers: Record<string, string>,
    signal?: AbortSignal
  ): Promise<string> => {
    const xml = await readWriteResult(
      await send("POST", `${objectUrl(key)}?uploads`, {
        headers,
        ...(signal && { signal }),
      })
    );

    const uploadId = XML_UPLOAD_ID_RE.exec(xml)?.groups?.value;

    if (!uploadId) {
      throw new FilesError(
        "Provider",
        `${providerLabel}: CreateMultipartUpload returned no UploadId`
      );
    }

    return decodeXmlText(uploadId);
  };

  /** CompleteMultipartUpload, returning the committed object's ETag. */
  const completeMultipart = async (
    key: string,
    uploadId: string,
    parts: readonly Pick<PartMeta, "etag" | "partNumber">[],
    signal?: AbortSignal
  ): Promise<string | undefined> => {
    const list = parts.map(
      ({ etag = "", partNumber }) =>
        `<Part><PartNumber>${partNumber}</PartNumber><ETag>${encodeXmlText(etag)}</ETag></Part>`
    );

    const xml = await readWriteResult(
      await send("POST", multipartUrl(key, uploadId), {
        body: new TextEncoder().encode(
          `<CompleteMultipartUpload>${list.join("")}</CompleteMultipartUpload>`
        ),
        headers: { "content-type": "application/xml" },
        ...(signal && { signal }),
      })
    );

    // A connection cut while S3 streams its whitespace can also end cleanly.
    if (!XML_COMPLETE_RESULT_RE.test(xml)) {
      throw new FilesError(
        "Provider",
        `${providerLabel}: CompleteMultipartUpload ended without a result, so the upload may not have been committed`
      );
    }

    return stripEtag(decodeXmlText(XML_ETAG_RE.exec(xml)?.groups?.value ?? ""));
  };

  /** AbortMultipartUpload: discard a session and the parts it holds. */
  const abortMultipart = async (
    key: string,
    uploadId: string
  ): Promise<void> => {
    await readWriteResult(await send("DELETE", multipartUrl(key, uploadId)));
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
    const signal = operationOpts?.signal;
    const carried: Record<string, string> = {};

    for (const [name, value] of source) {
      if (
        COPIED_OBJECT_HEADERS.has(name) ||
        name.startsWith(METADATA_HEADER_PREFIX)
      ) {
        carried[name] = value;
      }
    }

    const uploadId = await createMultipart(to, carried, signal);
    const sourceEtag = source.get("etag");

    const pin =
      awsHost && sourceEtag
        ? { "x-amz-copy-source-if-match": sourceEtag }
        : undefined;

    try {
      const parts: Pick<PartMeta, "etag" | "partNumber">[] = [];

      for (const part of copyParts(Number(source.get("content-length")))) {
        // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- sequential part copies, so a failure stops the copy and the abort below leaves no part in flight
        const result = await send(
          "PUT",
          `${multipartUrl(to, uploadId)}&partNumber=${part.partNumber}`,
          {
            headers: {
              "x-amz-copy-source": copySource(from),
              "x-amz-copy-source-range": `bytes=${part.start}-${part.end}`,
              ...pin,
            },
            ...(signal && { signal }),
          }
        );

        // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- part of the sequential part copy above
        const xml = await readWriteResult(result);
        const etag = XML_ETAG_RE.exec(xml)?.groups?.value;

        if (!etag) {
          throw new FilesError(
            "Provider",
            `${providerLabel}: UploadPartCopy returned no ETag for part ${part.partNumber}`
          );
        }

        parts.push({
          etag: decodeXmlText(etag),
          partNumber: part.partNumber,
        });
      }

      await completeMultipart(to, uploadId, parts, signal);
    } catch (error) {
      try {
        await abortMultipart(to, uploadId);
      } catch {
        // Best-effort: the copy's own failure is the one to report, and an
        // unaborted upload is reclaimed by the bucket's lifecycle rules.
      }

      throw error;
    }
  };

  /**
   * Drive a pause-able / resumable upload over S3's multipart API, as the
   * aws-sdk engine's driver does and with the same token, so a session moves
   * between the two engines.
   */
  const createResumableDriver = (
    key: string,
    driverOpts: ResumableDriverOptions
  ): PartsResumableDriver => {
    let partSize = resolveResumablePartSize(driverOpts.multipart);
    let uploadId: string | undefined;
    // The type the session was created with, known when `begin` ran in this
    // process. A resume token doesn't carry it (see `complete`).
    let contentType: string | undefined;

    const requireUploadId = (): string => {
      if (uploadId === undefined) {
        // Only reachable by driving the driver out of order (a part, probe, or
        // complete before `begin` / `adopt`): a misuse, not a provider answer.
        throw new FilesError(
          "Invalid",
          "S3 resumable upload has no session: call begin() or adopt() first."
        );
      }

      return uploadId;
    };

    return {
      adopt(session: ResumableUploadSession) {
        ({ partSize, uploadId } = requireS3Session(session, { bucket, key }));
      },
      // The per-attempt signal is deliberately not passed on: cancelling a
      // CreateMultipartUpload S3 already accepted would lose the only copy of
      // its UploadId. Left to land, the orchestrator discards the session.
      async begin(meta): Promise<ResumableUploadSession> {
        assertHeaderSafeUploadOptions(providerLabel, {
          ...driverOpts,
          contentType: meta.contentType,
        });
        ({ contentType } = meta);
        // Pinned in the token below, so a resume slices on the same boundaries.
        partSize = fitPartSizeToTotal(partSize, meta.total);

        uploadId = await createMultipart(key, {
          "content-type": meta.contentType,
          ...(driverOpts.cacheControl && {
            "cache-control": driverOpts.cacheControl,
          }),
          ...metadataHeaders(driverOpts.metadata),
        });

        return { bucket, key, partSize, provider: "s3", uploadId };
      },
      async complete(parts, callOpts): Promise<UploadResult> {
        const etag = await completeMultipart(
          key,
          requireUploadId(),
          parts,
          callOpts?.signal
        );

        // Described from what this upload sent, for when the HEAD can't.
        const committed: UploadResult = {
          // Without a type from `begin` (a resumed session), approximate it
          // from the key, as `list()` does.
          contentType: contentType ?? inferTypeFromName(key),
          key,
          size: parts.reduce((sum, part) => sum + part.size, 0),
          ...(etag && { etag }),
        };

        callOpts?.onCommitted?.(committed);

        // CompleteMultipartUpload doesn't return size/contentType; head the
        // object for authoritative metadata. Best-effort: the object has
        // committed and the upload id is gone, so a key allowed PutObject but
        // not HeadObject must not turn a finished upload into an error.
        try {
          const { headers } = await headResponse(key, callOpts);
          const stored = responseMeta(key, headers);

          // Another writer may have replaced the object since.
          if (stored.etag === etag) {
            return {
              ...stored,
              // `responseMeta` defaults a header the server or a proxy left
              // out, which would report a stored body as empty.
              contentType: headers.get("content-type") ?? committed.contentType,
              size: Number(headers.get("content-length") ?? committed.size),
            };
          }
        } catch {
          // `committed` stands.
        }

        return committed;
      },
      async discard() {
        if (uploadId !== undefined) {
          await abortMultipart(key, uploadId);
        }
      },
      mode: "parts",
      get partSize() {
        return partSize;
      },
      async probe(callOpts): Promise<{ committedParts: PartMeta[] }> {
        const url = multipartUrl(key, requireUploadId());
        const committedParts: PartMeta[] = [];
        let marker: string | undefined;

        do {
          // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- pagination: each page starts at the previous response's marker
          const res = await send(
            "GET",
            marker ? `${url}&part-number-marker=${marker}` : url,
            { ...(callOpts?.signal && { signal: callOpts.signal }) }
          );

          // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- part of the pagination above
          const xml = await readWriteResult(res);
          committedParts.push(...parseParts(xml));

          marker = XML_IS_TRUNCATED_RE.test(xml)
            ? XML_NEXT_PART_MARKER_RE.exec(xml)?.groups?.value
            : undefined;
        } while (marker);

        return { committedParts };
      },
      async uploadPart({ data, partNumber, signal }): Promise<PartMeta> {
        const res = await send(
          "PUT",
          `${multipartUrl(key, requireUploadId())}&partNumber=${partNumber}`,
          { body: data, ...(signal && { signal }) }
        );

        await readWriteResult(res);
        const etag = res.headers.get("etag");

        if (!etag) {
          throw new FilesError(
            "Provider",
            `${providerLabel}: UploadPart returned no ETag for part ${partNumber}. In a browser, the bucket's CORS rules must expose the ETag header.`,
            undefined,
            { permanent: true }
          );
        }

        return { etag, partNumber, size: data.byteLength };
      },
    };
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
      const xml = await readWriteResult(res);

      // Nor is a body without a result a copy: `move()` deletes the source on
      // the strength of it.
      if (!XML_COPY_RESULT_RE.test(xml)) {
        throw new FilesError(
          "Provider",
          `${providerLabel}: CopyObject ended without a result, so the object may not have been copied`
        );
      }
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
    resumableUpload: createResumableDriver,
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
          `${providerLabel}: multipart uploads are not supported by the fetch client (bodies go up as a single PUT). For a body of known length, pass \`control: new UploadControl()\` to upload it in parts. Otherwise use the aws-sdk client on a runtime where it runs (it needs a DOMParser, which Cloudflare Workers lack), or upload in a single request under the 5 GB PUT cap.`
        );
      }

      assertHeaderSafeUploadOptions(providerLabel, uploadOpts);

      const { data, contentType } = await normalizeBody(
        body,
        uploadOpts?.contentType
      );

      // Streams are buffered: a single SigV4 PUT needs a Content-Length up
      // front, and chunking a stream of unknown length is aws-sdk-client
      // territory.
      const bytes =
        data instanceof ReadableStream
          ? await collectStream(data, uploadOpts?.signal)
          : data;

      const res = await send("PUT", objectUrl(key), {
        body: bytes,
        headers: {
          "content-type": contentType,
          ...(uploadOpts?.cacheControl && {
            "cache-control": uploadOpts.cacheControl,
          }),
          ...metadataHeaders(uploadOpts?.metadata),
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
