import type { Readable } from "node:stream";

import { AuthType, createClient } from "webdav";
import type { FileStat, OAuthToken, WebDAVClient } from "webdav";

import type {
  Adapter,
  Body,
  ByteRange,
  DownloadOptions,
  FileInfo,
  ListOptions,
  ListResult,
  OperationOptions,
  SignedUpload,
  StoredFile,
  UploadResult,
} from "../index.js";
import {
  assertRangeHonored,
  collectStream,
  existsByProbe,
  httpRangeHeader,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  rangedSize,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isFunction, isNumber, isObject, isString } from "../internal/is.js";
import { inferTypeFromName } from "../internal/mime.js";
import { toWebStream as nodeToWebStream } from "../internal/node-stream";
import { joinRemotePath, trimSlashes } from "../internal/remote-path.js";
import { createStoredFile } from "../internal/stored-file.js";
import { compareKeys, pageKeyList } from "../internal/walk-paginate.js";

/**
 * Named auth strategy. `"basic"` is an alias for `"password"`. Maps onto the
 * `webdav` library's `AuthType`. Defaults: `"token"` when a `token` is passed,
 * `"password"` when a `username` is passed, otherwise `"none"`.
 */
export type WebdavAuthType =
  | "auto"
  | "basic"
  | "digest"
  | "none"
  | "password"
  | "token";

export interface WebdavAdapterOptions {
  /**
   * WebDAV server base URL — the collection virtual keys resolve under (e.g.
   * `https://dav.example.com/remote.php/dav/files/alice`). Falls back to
   * `WEBDAV_URL` (alias `WEBDAV_BASE_URL`).
   */
  baseUrl?: string;
  /** Username for basic/digest auth. Falls back to `WEBDAV_USERNAME` (alias `WEBDAV_USER`). */
  username?: string;
  /** Password for basic/digest auth. Falls back to `WEBDAV_PASSWORD`. */
  password?: string;
  /**
   * Auth strategy. Inferred when omitted (see {@link WebdavAuthType}). Falls
   * back to `WEBDAV_AUTH_TYPE`.
   */
  authType?: WebdavAuthType;
  /**
   * OAuth token, sent as `Authorization: <token_type> <access_token>`. Implies
   * `authType: "token"` when no `authType` is given.
   */
  token?: OAuthToken;
  /** Extra headers sent on every request (e.g. a custom auth header). */
  headers?: Record<string, string>;
  /**
   * Remote base directory. Virtual keys resolve under it; keys that escape it
   * (e.g. `../secret`) throw `Invalid`. Defaults to `"/"` (the collection the
   * `baseUrl` points at).
   */
  root?: string;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}`. When unset, `url()` throws: a WebDAV `GET`
   * needs auth, so there's no unauthenticated URL to hand out, and the
   * protocol has no signing primitive.
   */
  publicBaseUrl?: string;
  /**
   * Pre-configured `webdav` client. When passed, the adapter reuses it and
   * ignores the connection options above — the caller owns its configuration.
   */
  client?: WebDAVClient;
}

export type WebdavRaw = WebDAVClient;

export type WebdavAdapter = Adapter<WebdavRaw> & { readonly root: string };

// Under Node the `webdav` package routes requests through node-fetch, whose
// Response body is a Node Readable rather than a web stream; Bun and the
// browser hand back a web ReadableStream. Normalize so callers always get
// `getReader()`.
// What node-fetch declares its body as, plus the web stream Bun / browsers
// actually hand back.
type ResponseBody = NodeJS.ReadableStream | ReadableStream<Uint8Array>;

const isWebStream = (body: ResponseBody): body is ReadableStream<Uint8Array> =>
  isObject(body) && "getReader" in body && isFunction(body.getReader);

const toWebStream = (body: ResponseBody): ReadableStream<Uint8Array> => {
  if (isWebStream(body)) {
    return body;
  }

  // SAFETY: node-fetch's Response body is a `stream.Readable` (a PassThrough);
  // its types only describe it through the legacy `NodeJS.ReadableStream`
  // interface, which `Readable.toWeb` does not accept.
  const nodeReadable = body as Readable;

  return nodeToWebStream(nodeReadable);
};

// webdav 5.11 types `customRequest`'s result as a minimal structural Response
// with no `body`. The runtime value is still the fetch Response itself, so
// read the unread body structurally (and keep compiling against 5.10's types).
type CustomResponse = Awaited<ReturnType<WebDAVClient["customRequest"]>>;

const readBody = (res: CustomResponse): ResponseBody | null => {
  const body: unknown = "body" in res ? res.body : null;

  // SAFETY: the Response is node-fetch's (body: Readable) or the platform
  // fetch's (body: ReadableStream); any object body is one of the two.
  return isObject(body) ? (body as ResponseBody) : null;
};

// WebDAV errors from the `webdav` library carry the HTTP status on `.status`;
// classify on the standard status buckets. Transport failures (fetch rejected:
// DNS, connection refused, TLS) arrive with no status and fall through to
// Provider (retryable).
export const mapWebdavError = makeErrorMapper({
  codes: {
    conflict: new Set<string>(),
    notFound: new Set<string>(),
    unauthorized: new Set<string>(),
  },
  extract: (cause) => {
    const e = isObject(cause) ? cause : undefined;

    return {
      ...(e && "message" in e && isString(e.message) && { message: e.message }),
      ...(e && "status" in e && isNumber(e.status) && { status: e.status }),
    };
  },
  providerLabel: "WebDAV error",
});

// `webdav` before 5.12 hands a `401` back instead of throwing it once Digest
// auth is in play (`authType: "digest"`, or `"auto"` against a server that
// answers with a Digest challenge). A refused PUT then read as a stored file,
// a refused DELETE as a deleted one, and a refused GET as a file whose content
// is the server's error page. Apache answers `401`, not `403`, to a signed-in
// user who lacks the right, so a read-only account is enough to get there.
// Every response the adapter gets to see is checked here, so each supported
// version refuses one. The error carries `status` like the library's own, for
// `mapWebdavError` to classify.
const rejection = (res: { status: number; statusText: string }): Error =>
  Object.assign(
    new Error(`Invalid response: ${res.status} ${res.statusText}`.trimEnd()),
    { status: res.status }
  );

const assertAccepted = (res: { status: number; statusText: string }): void => {
  if (res.status >= 400) {
    throw rejection(res);
  }
};

// `assertAccepted` for the streamed GET, whose body is still unread: a refused
// response's is cancelled rather than left holding the connection open.
const acceptedBody = async (
  res: CustomResponse
): Promise<ResponseBody | null> => {
  const body = readBody(res);

  if (res.status >= 400) {
    await (body && toWebStream(body).cancel());

    throw rejection(res);
  }

  return body;
};

const LAST_MODIFIED_HEADER = "last-modified";

const AUTH_TYPES: Readonly<Record<WebdavAuthType, AuthType>> = {
  auto: AuthType.Auto,
  basic: AuthType.Password,
  digest: AuthType.Digest,
  none: AuthType.None,
  password: AuthType.Password,
  token: AuthType.Token,
};

const resolveAuthType = (value: string | undefined): AuthType | undefined => {
  if (!value) {
    return;
  }

  // SAFETY: the lookup tolerates an arbitrary string — an unknown mode reads
  // as `undefined`, which the guard below turns into a FilesError.
  const mapped = AUTH_TYPES[value as WebdavAuthType];

  if (!mapped) {
    throw new FilesError(
      "Invalid",
      `webdav: unknown authType ${JSON.stringify(value)}. Expected one of ${Object.keys(AUTH_TYPES).join(", ")}.`
    );
  }

  return mapped;
};

// WebDAV's detailed-response headers are a plain record; HTTP header names are
// case-insensitive, so look them up defensively rather than assuming a casing.
const headerValue = (
  headers: Record<string, string>,
  name: string
): string | undefined => {
  const lower = name.toLowerCase();

  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      return val;
    }
  }
};

const parseLastMod = (value: string | undefined | null): number | undefined => {
  if (!value) {
    return;
  }

  const ms = Date.parse(value);

  return Number.isNaN(ms) ? undefined : ms;
};

// getFileContents (binary) returns a Node Buffer, ArrayBuffer, or a typed-array
// view depending on the runtime — normalize every shape to a Uint8Array without
// copying.
/** `getFileContents({ details: true, format: "binary" })` as the library returns it. */
interface DetailedBinaryResponse {
  data: ArrayBuffer | ArrayBufferView;
  headers: Record<string, string>;
  status: number;
  statusText: string;
}

const toUint8 = (data: ArrayBuffer | ArrayBufferView): Uint8Array => {
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }

  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
};

// A tight ArrayBuffer over the bytes — putFileContents takes ArrayBuffer/Buffer,
// not an arbitrary Uint8Array view, so hand it a buffer with no slack.
const toArrayBuffer = (u8: Uint8Array): ArrayBuffer => {
  if (
    u8.byteOffset === 0 &&
    u8.byteLength === u8.buffer.byteLength &&
    u8.buffer instanceof ArrayBuffer
  ) {
    return u8.buffer;
  }

  return new Uint8Array(u8).buffer;
};

// Parent collection of a remote path, or "/" when the path sits at the root.
const parentOf = (remote: string): string => {
  const idx = remote.lastIndexOf("/");

  return idx <= 0 ? "/" : remote.slice(0, idx);
};

const resolveClient = (opts: WebdavAdapterOptions): WebDAVClient => {
  if (opts.client) {
    return opts.client;
  }

  const baseUrl =
    opts.baseUrl ?? readEnv("WEBDAV_URL") ?? readEnv("WEBDAV_BASE_URL");

  if (!baseUrl) {
    throw new FilesError(
      "Invalid",
      "webdav adapter: missing connection. Pass `baseUrl` (and `username` / `password`), set WEBDAV_URL / WEBDAV_USERNAME / WEBDAV_PASSWORD, or pass a pre-configured `client`."
    );
  }

  const username =
    opts.username ?? readEnv("WEBDAV_USERNAME") ?? readEnv("WEBDAV_USER");

  const password = opts.password ?? readEnv("WEBDAV_PASSWORD");

  // With no explicit mode, a `token` means token auth: the `webdav` library
  // itself only infers password auth (from `username`/`password`) and would
  // otherwise default to none, silently sending no Authorization header.
  const authType =
    resolveAuthType(opts.authType ?? readEnv("WEBDAV_AUTH_TYPE")) ??
    (opts.token ? AuthType.Token : undefined);

  return createClient(baseUrl, {
    ...(username && { username }),
    ...(password && { password }),
    ...(authType !== undefined && { authType }),
    ...(opts.token && { token: opts.token }),
    ...(opts.headers && { headers: opts.headers }),
  });
};

export const webdav = (opts: WebdavAdapterOptions = {}): WebdavAdapter => {
  const client = resolveClient(opts);
  const root = opts.root ?? "/";
  const { publicBaseUrl } = opts;

  // Directory to start list() from: the configured root as an absolute WebDAV
  // path, defaulting to "/" (the collection the baseUrl points at).
  const remoteRoot = (() => {
    const inner = trimSlashes(root === "." ? "" : root);

    return inner ? `/${inner}` : "/";
  })();

  const keyToRemote = (key: string): string => joinRemotePath(root, key);

  // WebDAV PUT/COPY/MOVE won't create missing parent collections — MKCOL them
  // first. Recursive createDirectory is idempotent on an existing tree; a
  // failure here (e.g. the collection already exists on a server that answers
  // 405) is swallowed, since the following operation surfaces any real problem.
  const ensureParentDir = async (
    remote: string,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    const dir = parentOf(remote);

    if (dir === "/") {
      return;
    }

    try {
      await client.createDirectory(dir, {
        recursive: true,
        ...(signal && { signal }),
      });
    } catch {
      // best-effort: the collection may already exist.
    }
  };

  // What sits at a remote path. WebDAV DELETE, COPY, and MOVE on a collection
  // act on everything under it (and COPY/MOVE with `Overwrite: T` onto a
  // collection replace it wholesale), so the object verbs look first: a
  // collection is not an object, exactly as `head`/`exists` report it.
  const statKind = async (
    remote: string,
    signal: AbortSignal | undefined
  ): Promise<"directory" | "file" | "missing"> => {
    try {
      // SAFETY: without `details: true`, `stat` resolves to the bare FileStat.
      const stat = (await client.stat(remote, {
        ...(signal && { signal }),
      })) as FileStat;

      return stat.type === "directory" ? "directory" : "file";
    } catch (error) {
      if (mapWebdavError(error).code === "NotFound") {
        return "missing";
      }

      throw error;
    }
  };

  // Guard a COPY/MOVE: the source must be a file (a collection would carry
  // its whole tree) and the destination must not be a collection (Overwrite
  // would replace everything under it with one file).
  const assertFileTransfer = async (
    from: string,
    fromRemote: string,
    to: string,
    toRemote: string,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    const [source, destination] = await Promise.all([
      statKind(fromRemote, signal),
      statKind(toRemote, signal),
    ]);

    if (source !== "file") {
      throw new FilesError(
        "NotFound",
        source === "directory"
          ? `webdav: ${from} is a collection, not a file`
          : `webdav: ${from} not found`
      );
    }

    if (destination === "directory") {
      throw new FilesError(
        "Conflict",
        `webdav: ${to} is a collection; refusing to replace it with a file`
      );
    }
  };

  // The size of a streamed GET: its Content-Length, or — for a chunked
  // response, which carries none — the file's size from a PROPFIND (narrowed to
  // the requested slice), rather than a size of 0 for a non-empty file.
  const streamedSize = async (
    contentLength: string | null,
    remote: string,
    range: ByteRange | undefined,
    signal: AbortSignal | undefined
  ): Promise<number> => {
    if (contentLength !== null && /^\d+$/u.test(contentLength)) {
      return Number(contentLength);
    }

    // SAFETY: without `details: true`, `stat` resolves to the bare FileStat.
    const stat = (await client.stat(remote, {
      ...(signal && { signal }),
    })) as FileStat;

    return range ? rangedSize(stat.size, range) : stat.size;
  };

  const adapter: WebdavAdapter = {
    capabilities: {
      delimiter: "any",
      // `url(key)` returns a permanent `publicBaseUrl` front URL when one is
      // configured.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // COPY / MOVE run server-side.
      serverSideCopy: true,
      // A WebDAV GET requires auth and the protocol has no signing primitive —
      // `url()` returns a `publicBaseUrl` front URL when configured, else
      // throws.
      signedUrl: { supported: false },
    },
    async copy(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);

      try {
        await assertFileTransfer(from, fromRemote, to, toRemote, opts2?.signal);

        if (fromRemote === toRemote) {
          // See `move`.
          return;
        }

        // Native server-side COPY — no body round-trip through this process.
        await ensureParentDir(toRemote, opts2?.signal);
        await client.copyFile(fromRemote, toRemote, {
          ...(opts2?.signal && { signal: opts2.signal }),
        });
      } catch (error) {
        throw mapWebdavError(error);
      }
    },
    async delete(key, opts2) {
      const remote = keyToRemote(key);

      try {
        // A collection is not an object, so deleting its key is the same
        // no-op as deleting a missing one — never a recursive DELETE.
        if ((await statKind(remote, opts2?.signal)) !== "file") {
          return;
        }

        // The DELETE `deleteFile` would send, through `customRequest` for
        // the response (see `rejection`).
        assertAccepted(
          await client.customRequest(remote, {
            method: "DELETE",
            ...(opts2?.signal && { signal: opts2.signal }),
          })
        );
      } catch (error) {
        const mapped = mapWebdavError(error);

        // Idempotent: a missing file is not an error.
        if (mapped.code === "NotFound") {
          return;
        }

        throw mapped;
      }
    },
    async download(key, downloadOpts?: DownloadOptions): Promise<StoredFile> {
      const remote = keyToRemote(key);
      const range = downloadOpts?.range;

      const rangeHeaders = range
        ? { Range: httpRangeHeader(range) }
        : undefined;

      if (downloadOpts?.as === "stream") {
        try {
          // customRequest returns the raw fetch Response with an unread body,
          // so response.body streams straight through without buffering.
          const res = await client.customRequest(remote, {
            method: "GET",
            ...(rangeHeaders && { headers: rangeHeaders }),
            ...(downloadOpts.signal && { signal: downloadOpts.signal }),
          });

          const body = await acceptedBody(res);

          if (!body) {
            throw new FilesError(
              "Provider",
              `webdav: GET ${key} returned no response body`
            );
          }

          const stream = toWebStream(body);
          let size: number;

          try {
            // Checked with the body in hand: a server that ignores Range is
            // already sending the whole object, which the catch cancels.
            if (range) {
              assertRangeHonored(res.status, "webdav");
            }

            size = await streamedSize(
              res.headers.get("content-length"),
              remote,
              range,
              downloadOpts.signal
            );
          } catch (error) {
            // Don't leave the GET's connection open behind the failure.
            await stream.cancel();
            throw error;
          }

          return createStoredFile(
            {
              contentType:
                res.headers.get("content-type") ?? inferTypeFromName(key),
              key,
              ...(parseLastMod(res.headers.get(LAST_MODIFIED_HEADER)) !==
                undefined && {
                lastModified: parseLastMod(
                  res.headers.get(LAST_MODIFIED_HEADER)
                ),
              }),
              size,
            },
            {
              factory: () => stream,
              kind: "stream",
            }
          );
        } catch (error) {
          throw mapWebdavError(error);
        }
      }

      try {
        // SAFETY: `details: true` resolves the detailed envelope and
        // `format: "binary"` makes its `data` bytes. The envelope declares
        // `headers: Headers`, but the library's `processResponsePayload`
        // hands back a plain header record — which is what `headerValue`
        // iterates.
        const result = (await client.getFileContents(remote, {
          details: true,
          format: "binary",
          ...(rangeHeaders && { headers: rangeHeaders }),
          ...(downloadOpts?.signal && { signal: downloadOpts.signal }),
        })) as DetailedBinaryResponse;

        assertAccepted(result);

        if (range) {
          assertRangeHonored(result.status, "webdav");
        }

        const bytes = toUint8(result.data);

        const lastModified = parseLastMod(
          headerValue(result.headers, LAST_MODIFIED_HEADER)
        );

        return createStoredFile(
          {
            contentType:
              headerValue(result.headers, "content-type") ??
              inferTypeFromName(key),
            key,
            ...(lastModified !== undefined && { lastModified }),
            size: bytes.byteLength,
          },
          { data: bytes, kind: "buffer" }
        );
      } catch (error) {
        throw mapWebdavError(error);
      }
    },
    exists(key, opts2?: OperationOptions) {
      const remote = keyToRemote(key);

      return existsByProbe(async () => {
        // SAFETY: without `details: true`, `stat` resolves to the bare FileStat.
        const stat = (await client.stat(remote, {
          ...(opts2?.signal && { signal: opts2.signal }),
        })) as FileStat;

        if (stat.type === "directory") {
          throw new FilesError("NotFound", `webdav: ${key} is a directory`);
        }
      }, mapWebdavError);
    },
    async head(key, opts2?: OperationOptions): Promise<FileInfo> {
      const remote = keyToRemote(key);

      try {
        // SAFETY: without `details: true`, `stat` resolves to the bare FileStat.
        const stat = (await client.stat(remote, {
          ...(opts2?.signal && { signal: opts2.signal }),
        })) as FileStat;

        if (stat.type === "directory") {
          throw new FilesError("NotFound", `webdav: ${key} is a directory`);
        }

        const lastModified = parseLastMod(stat.lastmod);

        return {
          contentType: stat.mime ?? inferTypeFromName(key),
          key,
          ...(lastModified !== undefined && { lastModified }),
          size: stat.size,
        };
      } catch (error) {
        throw mapWebdavError(error);
      }
    },
    async list(options?: ListOptions): Promise<ListResult> {
      const signal = options?.signal;
      const keys: string[] = [];

      const meta = new Map<
        string,
        { size: number; lastModified?: number; contentType?: string }
      >();

      const walk = async (dir: string, prefix: string): Promise<void> => {
        let entries: FileStat[];

        try {
          entries = await client.getDirectoryContents(dir, {
            details: false,
            ...(signal && { signal }),
          });
        } catch (error) {
          // A subcollection that vanished between its parent's listing and
          // this one is skipped rather than ending the whole walk. The root
          // (empty prefix) propagates to the handler below.
          if (prefix && mapWebdavError(error).code === "NotFound") {
            return;
          }

          throw error;
        }

        for (const entry of entries) {
          const childKey = prefix
            ? `${prefix}/${entry.basename}`
            : entry.basename;

          if (entry.type === "directory") {
            const childPath =
              dir === "/" ? `/${entry.basename}` : `${dir}/${entry.basename}`;

            // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- recursive walk: WebDAV has no native prefix scan across collections.
            await walk(childPath, childKey);
          } else {
            keys.push(childKey);
            meta.set(childKey, {
              ...(parseLastMod(entry.lastmod) !== undefined && {
                lastModified: parseLastMod(entry.lastmod),
              }),
              size: entry.size,
              ...(entry.mime && { contentType: entry.mime }),
            });
          }
        }
      };

      try {
        await walk(remoteRoot, "");
      } catch (error) {
        const mapped = mapWebdavError(error);

        // An empty/nonexistent root lists as empty, matching the fs adapter.
        if (mapped.code === "NotFound") {
          return { items: [] };
        }

        throw mapped;
      }

      keys.sort(compareKeys);

      const page = pageKeyList(keys, {
        ...(options?.delimiter && { delimiter: options.delimiter }),
        ...(options?.cursor !== undefined && { cursor: options.cursor }),
        ...(options?.limit !== undefined && { limit: options.limit }),
        ...(options?.prefix !== undefined && { prefix: options.prefix }),
      });

      const items: FileInfo[] = page.keys.map((key) => {
        const m = meta.get(key);

        return {
          contentType: m?.contentType ?? inferTypeFromName(key),
          key,
          ...(m?.lastModified !== undefined && {
            lastModified: m.lastModified,
          }),
          size: m?.size ?? 0,
        };
      });

      return {
        items,
        ...(page.cursor !== undefined && { cursor: page.cursor }),
        ...(page.prefixes && { prefixes: page.prefixes }),
      };
    },
    async move(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);

      try {
        await assertFileTransfer(from, fromRemote, to, toRemote, opts2?.signal);

        if (fromRemote === toRemote) {
          // Two spellings of one path (`a//b`, `a/./b`): a no-op, like moving
          // a key onto itself. A server clears the destination of an
          // overwriting MOVE first, which here is the source; one that checks
          // for it answers 403.
          return;
        }

        // Native server-side MOVE — no body round-trip.
        await ensureParentDir(toRemote, opts2?.signal);
        await client.moveFile(fromRemote, toRemote, {
          ...(opts2?.signal && { signal: opts2.signal }),
        });
      } catch (error) {
        throw mapWebdavError(error);
      }
    },
    name: "webdav",
    get raw(): WebdavRaw {
      return client;
    },
    get root() {
      return root;
    },
    signedUploadUrl(_key, _signOpts): Promise<SignedUpload> {
      return Promise.reject(
        new FilesError(
          "Unsupported",
          "webdav: signedUploadUrl() is not supported. WebDAV has no presigned-upload concept — use upload()."
        )
      );
    },
    async upload(key, body: Body, options): Promise<UploadResult> {
      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither). `contentType` is sent as the PUT
      // Content-Type so servers that persist it round-trip it on read.
      const remote = keyToRemote(key);

      try {
        const { data, contentType, contentLength } = await normalizeBody(
          body,
          options?.contentType
        );

        // Unknown-length streams are buffered: WebDAV PUT needs a length up
        // front, and this adapter has no resumable/chunked path.
        const bytes =
          data instanceof ReadableStream ? await collectStream(data) : data;

        await ensureParentDir(remote, options?.signal);

        // The PUT `putFileContents` would send, through `customRequest`: it
        // returns the response, where `putFileContents` returns `true` for
        // any it didn't throw (see `rejection`).
        assertAccepted(
          await client.customRequest(remote, {
            data: toArrayBuffer(bytes),
            headers: {
              "Content-Length": String(bytes.byteLength),
              "Content-Type": contentType,
            },
            method: "PUT",
            ...(options?.signal && { signal: options.signal }),
          })
        );

        return {
          contentType,
          key,
          size: contentLength ?? bytes.byteLength,
        } satisfies UploadResult;
      } catch (error) {
        throw mapWebdavError(error);
      }
    },
    url(key, urlOpts): Promise<string> {
      // Validate the key (traversal guard) even though we don't connect.
      keyToRemote(key);

      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "webdav: `responseContentDisposition` is not supported. WebDAV publicBaseUrl URLs are static HTTP-front URLs, with no signature in which to bind the override."
        );
      }

      if (publicBaseUrl) {
        return Promise.resolve(joinPublicUrl(publicBaseUrl, key));
      }

      throw new FilesError(
        "Unsupported",
        "webdav: url() requires `publicBaseUrl`. A WebDAV GET needs authentication and the protocol has no signing primitive; configure `publicBaseUrl` to point at an HTTP server fronting the same tree, or use download()."
      );
    },
  };

  return adapter;
};
