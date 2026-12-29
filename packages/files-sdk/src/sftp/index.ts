import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";

import SftpClient from "ssh2-sftp-client";

import type {
  Adapter,
  AdapterDeleteManyOptions,
  Body,
  BulkError,
  DeleteManyResult,
  DownloadOptions,
  FileInfo,
  ListOptions,
  ListResult,
  OffsetResumableDriver,
  OperationOptions,
  ResumableUploadSession,
  SignedUpload,
  StoredFile,
  UploadResult,
} from "../index.js";
import {
  collectStream,
  existsByProbe,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  rangedSize,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isFunction, isNumber, isObject, isString } from "../internal/is.js";
import { inferTypeFromName } from "../internal/mime.js";
import {
  toNodeReadable,
  toWebStream,
  uint8ToBuffer,
} from "../internal/node-stream.js";
import {
  RESUMABLE_STAGING_SUFFIX,
  assertNotStagingPath,
  isStagingPath,
  joinRemotePath,
  mayBeSameFile,
  parsePort,
  trimSlashes,
} from "../internal/remote-path.js";
import { abortError, throwIfAborted } from "../internal/retry.js";
import { createStoredFile } from "../internal/stored-file.js";
import {
  canHoldPrefix,
  compareKeys,
  pageKeyList,
} from "../internal/walk-paginate.js";

// `ssh2-sftp-client` 12 takes its types from `@types/ssh2-sftp-client`, which
// hangs them off the class as a namespace (`SftpClient.ConnectOptions`); 13
// ships its own declarations and exports them by name (`SftpConnectConfig`).
// Derived from the class's methods, they resolve on either, including in the
// declarations this module publishes.

/** What `connect()` accepts: every ssh2 connect option. */
type SftpConnectOptions = Parameters<SftpClient["connect"]>[0];

/** What `stat()` resolves to. */
type SftpFileStats = Awaited<ReturnType<SftpClient["stat"]>>;

/** One `list()` entry. */
type SftpFileInfo = Awaited<ReturnType<SftpClient["list"]>>[number];

export interface SftpAdapterOptions {
  /** SFTP host. Falls back to `SFTP_HOST`. */
  host?: string;
  /** Trusted OpenSSH SHA256 fingerprint(s). Falls back to comma-separated
   * SFTP_HOST_FINGERPRINT. Required for owned connections unless a custom
   * connectOptions.hostVerifier is supplied. */
  hostFingerprint?: string | readonly string[];
  /** Port. Falls back to `SFTP_PORT`, then `22`. */
  port?: number;
  /** Username. Falls back to `SFTP_USERNAME`. */
  username?: string;
  /**
   * Password authentication. Falls back to `SFTP_PASSWORD`. When both this and
   * `privateKey` are set, ssh2 tries the password first, then the key.
   */
  password?: string;
  /** Private key (PEM) for key-based auth. Falls back to `SFTP_PRIVATE_KEY`. */
  privateKey?: string | Buffer;
  /** Passphrase for an encrypted `privateKey`. Falls back to `SFTP_PASSPHRASE`. */
  passphrase?: string;
  /**
   * Remote base directory. Virtual keys resolve under it; keys that escape it
   * (e.g. `../etc/passwd`) throw `Invalid`. An absolute root (`/uploads`)
   * yields absolute paths; the default (`"."`) keeps paths relative to the
   * connection's login directory — the common chroot/home case.
   */
  root?: string;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` — useful when an HTTP server fronts the same
   * tree. When unset, `url()` throws: SFTP serves no HTTP and has no signing
   * primitive.
   */
  publicBaseUrl?: string;
  /** Connection-ready timeout in milliseconds, passed through to ssh2. */
  readyTimeout?: number;
  /**
   * Extra ssh2 connect options merged into the resolved config (e.g.
   * `hostVerifier`, `algorithms`, `agent`). Wins over the discrete fields.
   */
  connectOptions?: SftpConnectOptions;
  /**
   * Pre-connected `ssh2-sftp-client` instance. When passed, the adapter reuses
   * it for every call and never opens or closes a connection — the caller owns
   * the socket lifecycle. This is the high-throughput path: connect once and
   * inject, rather than paying a handshake per operation.
   */
  client?: SftpClient;
}

export type SftpRaw = SftpClient | { connect: () => Promise<SftpClient> };

export type SftpAdapter = Adapter<SftpRaw> & { readonly root: string };

const DEFAULT_PORT = 22;

// ssh2 surfaces SFTP protocol failures as small integer status codes; map the
// ones we classify to the errno-style strings the error mapper keys on.
const SFTP_STATUS_CODE: ReadonlyMap<number, string> = new Map([
  [2, "ENOENT"],
  [3, "EACCES"],
  [4, "FAILURE"],
]);

export const mapSftpError = makeErrorMapper({
  codes: {
    conflict: new Set(["EEXIST"]),
    notFound: new Set(["ENOENT", "ENOTDIR", "NO_SUCH_FILE"]),
    unauthorized: new Set([
      "EACCES",
      "EPERM",
      "EAUTH",
      "EAUTHFAIL",
      // ssh2-sftp-client's own "bad authentication" code.
      "ERR_BAD_AUTH",
    ]),
  },
  // SFTP errors aren't HTTP — classify purely on the (normalized) string code,
  // with a message sniff for the auth/transport cases ssh2 reports as plain
  // Error without a useful `.code`. Leave `status` unset so the HTTP buckets
  // never fire.
  extract: (cause) => {
    let code: string | undefined;
    let message: string | undefined;

    if (isObject(cause)) {
      if ("code" in cause && isNumber(cause.code)) {
        code = SFTP_STATUS_CODE.get(cause.code);
      } else if ("code" in cause && isString(cause.code)) {
        ({ code } = cause);
      }

      if ("message" in cause && isString(cause.message)) {
        ({ message } = cause);
      }
    }

    if ((!code || code === "ERR_GENERIC_CLIENT") && message) {
      if (/no such file|not found/iu.test(message)) {
        code = "ENOENT";
      } else if (
        /permission denied|host denied|all configured authentication|authentication failed/iu.test(
          message
        )
      ) {
        code = "EACCES";
      }
    }

    return { ...(code && { code }), ...(message && { message }) };
  },
  providerLabel: "SFTP error",
});

// `get()` without a destination resolves to the file's bytes as a Buffer,
// except for an empty file: ssh2-sftp-client then resolves to a bare `[]`,
// which `put()` rejects after it has already truncated the target. (Its
// string / WritableStream results only apply when a `dst` is passed.)
const getBuffer = async (
  client: SftpClient,
  remote: string
): Promise<Buffer> => {
  const got = await client.get(remote);

  return Buffer.isBuffer(got) ? got : Buffer.alloc(0);
};

const bufferToUint8 = (buf: Buffer): Uint8Array =>
  new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

// Parent directory of a remote path. "" when the path has no directory
// component (a bare filename in the login dir); "/" stays "/".
const remoteDirname = (path: string): string => {
  const idx = path.lastIndexOf("/");

  if (idx === -1) {
    return "";
  }

  return idx === 0 ? "/" : path.slice(0, idx);
};

// Base SFTP (v3) `rename` refuses an existing target on OpenSSH and most other
// servers. Replace the target (for a resumable upload's staged partial, or a
// `move()` source) only when that's what is in the way: the source is still
// there and so is a file at the target. Deleting the target first is the one
// window where the key is briefly absent; if the second rename fails too, the
// source is left intact. Paths a server may read as one name (`A.txt` and
// `a.txt`) never take the fallback: there the "target" is the source itself,
// and deleting it would lose the file.
const renameOver = async (
  client: SftpClient,
  from: string,
  to: string
): Promise<void> => {
  try {
    await client.rename(from, to);
  } catch (error) {
    if (
      mayBeSameFile(from, to) ||
      (await client.exists(from)) !== "-" ||
      (await client.exists(to)) !== "-"
    ) {
      throw error;
    }

    await client.delete(to, true);
    await client.rename(from, to);
  }
};

// A directory is not an object (`head` and `exists` report it missing). A
// server opens one fine and only fails the read with a generic FAILURE, which
// would surface as a retryable Provider error — or, streamed, as a file that
// errors mid-read — so `download` and `copy` refuse it from the stat, before
// any read.
const assertNotDirectory = (stat: SftpFileStats, key: string): void => {
  if (stat.isDirectory) {
    throw new FilesError("NotFound", `sftp: ${key} is a directory`);
  }
};

// Idempotent unlink: a missing file is not an error (`notFoundOK`). Neither is
// a directory — it is not an object, so deleting its key is the same no-op —
// but `unlink` on one is refused with an SFTP status (FAILURE on Linux,
// PERMISSION_DENIED on BSD). Only such a status reply is checked against the
// path; a transport failure, and a refusal to unlink a file, propagate.
const removeIfPresent = async (
  client: SftpClient,
  remote: string
): Promise<void> => {
  try {
    await client.delete(remote, true);
  } catch (error) {
    const refused = isObject(error) && "code" in error && isNumber(error.code);

    if (!refused || (await client.exists(remote)) !== "d") {
      throw error;
    }
  }
};

type Resolved =
  | { injected: SftpClient }
  | { connectConfig: SftpConnectOptions };

const validPin = /^SHA256:[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]$/u;

const serverIdentity = (opts: SftpAdapterOptions): SftpConnectOptions => {
  const configured = opts.hostFingerprint ?? readEnv("SFTP_HOST_FINGERPRINT");

  if (configured === undefined) {
    const hostVerifier = opts.connectOptions?.hostVerifier;

    if (isFunction(hostVerifier)) {
      // A method on the prototype would be lost in the config spread.
      return { hostVerifier };
    }

    throw new FilesError(
      "Invalid",
      "sftp: set hostFingerprint or SFTP_HOST_FINGERPRINT, or provide connectOptions.hostVerifier"
    );
  }

  if (
    opts.connectOptions?.hostHash !== undefined ||
    opts.connectOptions?.hostVerifier !== undefined
  ) {
    throw new FilesError(
      "Invalid",
      "sftp: hostFingerprint cannot be combined with hostHash or hostVerifier"
    );
  }

  const pins = isString(configured)
    ? configured.split(",").map((pin) => pin.trim())
    : configured;

  if (
    !Array.isArray(pins) ||
    !pins.length ||
    !pins.every((pin) => isString(pin) && validPin.test(pin))
  ) {
    throw new FilesError(
      "Invalid",
      "sftp: expected an OpenSSH SHA256: host fingerprint for each trusted key"
    );
  }

  const trusted = new Set(pins);

  return {
    hostVerifier: (key: Buffer) =>
      trusted.has(
        `SHA256:${createHash("sha256").update(key).digest("base64").slice(0, -1)}`
      ),
  };
};

const resolveConnection = (opts: SftpAdapterOptions): Resolved => {
  if (opts.client) {
    if (opts.hostFingerprint !== undefined) {
      throw new FilesError(
        "Invalid",
        "sftp: verify the host key when connecting an injected client"
      );
    }

    return { injected: opts.client };
  }

  const host = opts.host ?? readEnv("SFTP_HOST");
  const username = opts.username ?? readEnv("SFTP_USERNAME");

  if (!(host && username)) {
    throw new FilesError(
      "Invalid",
      "sftp adapter: missing connection. Pass `host` + `username` (and `password` or `privateKey`), set SFTP_HOST / SFTP_USERNAME / SFTP_PASSWORD / SFTP_PRIVATE_KEY, or pass a pre-connected `client`."
    );
  }

  const envPort = readEnv("SFTP_PORT");
  const password = opts.password ?? readEnv("SFTP_PASSWORD");
  const privateKey = opts.privateKey ?? readEnv("SFTP_PRIVATE_KEY");
  const passphrase = opts.passphrase ?? readEnv("SFTP_PASSPHRASE");

  const connectConfig: SftpConnectOptions = {
    host,
    port:
      opts.port ?? (envPort ? parsePort("SFTP_PORT", envPort) : DEFAULT_PORT),
    username,
    ...(password && { password }),
    ...(privateKey && { privateKey }),
    ...(passphrase && { passphrase }),
    ...(opts.readyTimeout !== undefined && { readyTimeout: opts.readyTimeout }),
    ...opts.connectOptions,
    ...serverIdentity(opts),
  };

  return { connectConfig };
};

const ensureParentDir = async (
  client: SftpClient,
  remote: string
): Promise<void> => {
  const dir = remoteDirname(remote);

  if (dir && dir !== "/") {
    // recursive mkdir is idempotent in ssh2-sftp-client. Its path
    // normalizer treats ANY leading "." as a "./" prefix and slices two
    // characters off, so a relative dir like ".well-known/acme" would be
    // created as "ell-known/acme". Anchor relative dirs with an explicit
    // "./" (absolute and already-anchored "./" / "../" paths are left
    // alone) so dot-prefixed directories survive the round trip.
    const anchored = dir.startsWith("/") || /^\.\.?(?:\/|$)/u.test(dir);
    await client.mkdir(anchored ? dir : `./${dir}`, true);
  }
};

export const sftp = (opts: SftpAdapterOptions = {}): SftpAdapter => {
  const resolved = resolveConnection(opts);
  const root = opts.root ?? ".";
  const { publicBaseUrl } = opts;

  // Starting directory for list(): the configured root as an absolute or
  // relative path, defaulting to "." (login dir) when empty.
  const remoteRoot = (() => {
    const inner = trimSlashes(root === "." ? "" : root);

    if (!inner) {
      return root.startsWith("/") ? "/" : ".";
    }

    return root.startsWith("/") ? `/${inner}` : inner;
  })();

  const keyToRemote = (key: string): string => joinRemotePath(root, key);

  const connectNew = async (): Promise<SftpClient> => {
    const client = new SftpClient();

    if ("connectConfig" in resolved) {
      await client.connect(resolved.connectConfig);
    }

    return client;
  };

  // Connect-per-operation with an injectable-client escape hatch. An injected
  // client is reused and never closed; an owned connection is opened fresh and
  // closed in the caller's `finally`. `release` is idempotent so the abort
  // listener and the `finally` can both call it.
  const acquire = async (): Promise<{
    client: SftpClient;
    release: () => Promise<void>;
  }> => {
    if ("injected" in resolved) {
      return { client: resolved.injected, release: () => Promise.resolve() };
    }

    const client = await connectNew();
    let released = false;

    return {
      client,
      release: async () => {
        if (released) {
          return;
        }

        released = true;

        try {
          await client.end();
        } catch {
          // best-effort: a close failure must not mask the operation result.
        }
      },
    };
  };

  // Connect/auth failures go through the same mapper as operation errors, so a
  // rejected login is Unauthorized rather than a retryable Provider. A call
  // whose signal fired during the handshake closes the connection straight
  // away: the caller has already been rejected, so the operation must not run
  // behind their back (they may have retried it since).
  const acquireMapped = async (
    signal: AbortSignal | undefined
  ): Promise<{
    client: SftpClient;
    release: () => Promise<void>;
  }> => {
    let lease: Awaited<ReturnType<typeof acquire>>;

    try {
      lease = await acquire();
    } catch (error) {
      throw mapSftpError(error);
    }

    if (signal?.aborted) {
      await lease.release();
      throw abortError(signal.reason);
    }

    return lease;
  };

  const run = async <T>(
    signal: AbortSignal | undefined,
    fn: (client: SftpClient) => Promise<T>
  ): Promise<T> => {
    const { client, release } = await acquireMapped(signal);

    // On abort, tear the socket down so the in-flight op stops promptly. The
    // core (`runWithSignal`) has already rejected the caller's promise; this
    // just stops us holding the connection until the op finishes naturally.
    const onAbort = (): void => {
      void release();
    };

    signal?.addEventListener("abort", onAbort, { once: true });

    try {
      return await fn(client);
    } catch (error) {
      throw mapSftpError(error);
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await release();
    }
  };

  const adapter: SftpAdapter = {
    // No `uploadProgress` — see `upload()` below for why.
    capabilities: {
      delimiter: "any",
      // `url(key)` returns a permanent `publicBaseUrl` front URL when one is
      // configured.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // No server-side copy — `copy()` round-trips the bytes through the
      // client.
      serverSideCopy: false,
      // SFTP serves no HTTP and has no signing primitive — `url()` returns a
      // `publicBaseUrl` front URL when configured, else throws.
      signedUrl: { supported: false },
    },
    async copy(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);
      assertNotStagingPath("sftp", toRemote, to);
      // SFTP has no portable server-side copy, so round-trip the bytes through
      // the client over a single connection. Buffers the whole object — see
      // the adapter docs for the large-file caveat.
      await run(opts2?.signal, async (client) => {
        assertNotDirectory(await client.stat(fromRemote), from);
        const buf = await getBuffer(client, fromRemote);
        await ensureParentDir(client, toRemote);
        await client.put(buf, toRemote);
      });
    },
    async delete(key, opts2) {
      const remote = keyToRemote(key);
      await run(opts2?.signal, async (client) => {
        // Idempotent for a missing file or a directory key; see
        // `removeIfPresent`.
        await removeIfPresent(client, remote);
      });
    },
    async deleteMany(
      keys,
      opts2?: AdapterDeleteManyOptions
    ): Promise<DeleteManyResult> {
      const deleted: string[] = [];
      const errors: BulkError[] = [];

      if (keys.length === 0) {
        return { results: deleted };
      }

      const signal = opts2?.signal;
      // One connection, sequential deletes — opening a socket per key (the
      // default fan-out) would trip server session limits. Once the signal
      // aborts the core has already reported these keys, so stop before the
      // next delete rather than keep going behind its result.
      await run(signal, async (client) => {
        for (const key of keys) {
          throwIfAborted(signal);

          try {
            // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- single SFTP connection: concurrent deletes would trip server session limits, and stopOnError early-exits
            await removeIfPresent(client, keyToRemote(key));
            deleted.push(key);
          } catch (error) {
            errors.push({ error: mapSftpError(error), key });

            if (opts2?.stopOnError) {
              return;
            }
          }
        }
      });

      return errors.length === 0
        ? { results: deleted }
        : { errors, results: deleted };
    },
    async download(key, downloadOpts?: DownloadOptions): Promise<StoredFile> {
      const remote = keyToRemote(key);
      const range = downloadOpts?.range;

      // SFTP read streams take native `start`/`end` byte offsets (both
      // inclusive, like Node's fs streams and our ByteRange), so a range maps
      // straight through with no client-side slicing. An omitted `end` reads to
      // EOF.
      const readStreamOptions = range
        ? {
            start: range.start,
            ...(range.end !== undefined && { end: range.end }),
          }
        : undefined;

      if (downloadOpts?.as === "stream") {
        // Streaming holds the connection open until the stream is consumed, so
        // we bypass `run`'s finally-close and instead release when the stream
        // ends, errors, or closes.
        const { signal } = downloadOpts;
        const { client, release } = await acquireMapped(signal);

        try {
          const stat = await client.stat(remote);
          // Aborted during the stat: the caller will never see a stream, so
          // opening one would leave the connection open with nobody to read
          // or cancel it.
          throwIfAborted(signal);
          assertNotDirectory(stat, key);
          const nodeStream = client.createReadStream(remote, readStreamOptions);

          const onAbort = (): void => {
            nodeStream.destroy();
            void release();
          };

          // Detach from the signal once the stream settles: it can be a
          // long-lived (e.g. constructor-level) signal, and a listener left
          // behind would pin this connection and stream for its lifetime.
          const cleanup = (): void => {
            signal?.removeEventListener("abort", onAbort);
            void release();
          };

          nodeStream.once("end", cleanup);
          nodeStream.once("error", cleanup);
          nodeStream.once("close", cleanup);
          signal?.addEventListener("abort", onAbort, { once: true });

          return createStoredFile(
            {
              contentType: inferTypeFromName(key),
              key,
              ...(Number.isFinite(stat.modifyTime) && {
                lastModified: stat.modifyTime,
              }),
              size: range ? rangedSize(stat.size, range) : stat.size,
            },
            {
              factory: () => toWebStream(nodeStream),
              kind: "stream",
            }
          );
        } catch (error) {
          await release();
          throw mapSftpError(error);
        }
      }

      return run(downloadOpts?.signal, async (client) => {
        const stat = await client.stat(remote);
        assertNotDirectory(stat, key);
        let bytes: Uint8Array;

        if (readStreamOptions) {
          // Ranged read: `createReadStream` carries the native start/end byte
          // offsets (the `get()` options type doesn't surface them). Drain it
          // into a buffer for the non-stream response.
          const nodeStream = client.createReadStream(remote, readStreamOptions);
          bytes = await collectStream(toWebStream(nodeStream));
        } else {
          bytes = bufferToUint8(await getBuffer(client, remote));
        }

        return createStoredFile(
          {
            contentType: inferTypeFromName(key),
            key,
            ...(Number.isFinite(stat.modifyTime) && {
              lastModified: stat.modifyTime,
            }),
            size: bytes.byteLength,
          },
          { data: bytes, kind: "buffer" }
        );
      });
    },
    exists(key, opts2?: OperationOptions) {
      const remote = keyToRemote(key);

      return existsByProbe(
        () =>
          run(opts2?.signal, async (client) => {
            const type = await client.exists(remote);

            if (type === false || type === "d") {
              throw new FilesError(
                "NotFound",
                `sftp: ${key} is not a file (exists=${String(type)})`
              );
            }
          }),
        mapSftpError
      );
    },
    head(key, opts2?: OperationOptions): Promise<FileInfo> {
      const remote = keyToRemote(key);

      return run(opts2?.signal, async (client) => {
        const stat = await client.stat(remote);

        if (stat.isDirectory) {
          throw new FilesError("NotFound", `sftp: ${key} is a directory`);
        }

        return {
          contentType: inferTypeFromName(key),
          key,
          ...(Number.isFinite(stat.modifyTime) && {
            lastModified: stat.modifyTime,
          }),
          size: stat.size,
        };
      });
    },
    list(options?: ListOptions): Promise<ListResult> {
      return run(options?.signal, async (client) => {
        const wanted = options?.prefix ?? "";
        const keys: string[] = [];
        const meta = new Map<string, { size: number; modifyTime: number }>();

        const walk = async (dir: string, prefix: string): Promise<void> => {
          let entries: SftpFileInfo[];

          try {
            entries = await client.list(dir);
          } catch (error) {
            // A subdirectory that vanished between its parent's listing and
            // this one is skipped rather than ending the whole walk. The
            // root (empty prefix) propagates to the handler below.
            if (prefix && mapSftpError(error).code === "NotFound") {
              return;
            }

            throw error;
          }

          for (const entry of entries) {
            if (entry.type === "l") {
              // Skip symlinks: following them risks loops and root escapes.
              continue;
            }

            const childKey = prefix ? `${prefix}/${entry.name}` : entry.name;

            const childPath =
              dir === "/" ? `/${entry.name}` : `${dir}/${entry.name}`;

            if (entry.type === "d") {
              if (canHoldPrefix(childKey, wanted)) {
                // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- recursive walk over a single shared SFTP connection that cannot multiplex
                await walk(childPath, childKey);
              }
            } else if (isStagingPath(entry.name)) {
              // An in-progress resumable upload's partial, not an object.
              continue;
            } else {
              keys.push(childKey);
              meta.set(childKey, {
                modifyTime: entry.modifyTime,
                size: entry.size,
              });
            }
          }
        };

        try {
          await walk(remoteRoot, "");
        } catch (error) {
          // An empty/nonexistent root lists as empty, matching the fs adapter.
          if (mapSftpError(error).code === "NotFound") {
            return { items: [] };
          }

          throw error;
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
            contentType: inferTypeFromName(key),
            key,
            ...(m &&
              Number.isFinite(m.modifyTime) && {
                lastModified: m.modifyTime,
              }),
            size: m?.size ?? 0,
          };
        });

        return {
          items,
          ...(page.cursor !== undefined && { cursor: page.cursor }),
          ...(page.prefixes && { prefixes: page.prefixes }),
        };
      });
    },
    async move(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);
      assertNotStagingPath("sftp", toRemote, to);

      if (fromRemote === toRemote) {
        // Two spellings of one path (`a//b`, `a/./b`): a no-op, like moving a
        // key onto itself.
        return;
      }

      await run(opts2?.signal, async (client) => {
        // `rename` moves a directory with everything under it. A directory
        // is not an object (`head` reports it as NotFound), so neither is its
        // move — and a missing source is settled here too, before a parent
        // folder is created for a destination that will never arrive.
        const source = await client.exists(fromRemote);

        if (source === false || source === "d") {
          throw new FilesError(
            "NotFound",
            source === "d"
              ? `sftp: ${from} is a directory, not a file`
              : `sftp: ${from} not found`
          );
        }

        // Native rename — no body round-trip. Ensure the destination's parent
        // exists first (rename won't create it). An existing destination is
        // overwritten, as on every other adapter: base SFTP `rename` refuses
        // it on OpenSSH and most servers, so `renameOver` falls back to
        // delete-then-rename (not atomic: the key is briefly absent).
        await ensureParentDir(client, toRemote);
        await renameOver(client, fromRemote, toRemote);
      });
    },
    name: "sftp",
    get raw(): SftpRaw {
      return "injected" in resolved
        ? resolved.injected
        : { connect: connectNew };
    },
    resumableUpload(key, resumableOpts): OffsetResumableDriver {
      const remote = keyToRemote(key);
      assertNotStagingPath("sftp", remote, key);
      // Chunks append to a staging file next to the target, renamed over it
      // only by `complete()`: the existing object stays intact (and readable)
      // until then, a paused or crashed upload never shows up as a truncated
      // object, and `discard()` only removes the partial. The path derives
      // from the key alone, so a resume in another process finds it.
      const staging = `${remote}${RESUMABLE_STAGING_SUFFIX}`;
      // The staging file's size, as last seen by `probe()` or `uploadAt()`.
      let staged = 0;

      return {
        adopt(session: ResumableUploadSession) {
          if (session.provider !== "sftp") {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on an sftp adapter.`
            );
          }

          if (session.key !== key) {
            throw new FilesError(
              "Invalid",
              "Resume token does not match this upload's key."
            );
          }
        },
        async begin(): Promise<ResumableUploadSession> {
          // `metadata` / `cacheControl` are rejected centrally by the Files
          // wrapper before a resumable upload ever reaches here.
          await run(undefined, async (client) => {
            await ensureParentDir(client, remote);
            // Clear any stale partial so appended chunks build a fresh file.
            await client.delete(staging, true);
          });

          return { key, provider: "sftp" };
        },
        complete(_parts, callOpts): Promise<UploadResult> {
          return run(undefined, async (client) => {
            await renameOver(client, staging, remote);

            const committed: UploadResult = {
              contentType: inferTypeFromName(key),
              key,
              size: staged,
            };

            callOpts?.onCommitted?.(committed);
            const stat = await client.stat(remote);

            return {
              ...committed,
              ...(Number.isFinite(stat.modifyTime) && {
                lastModified: stat.modifyTime,
              }),
              size: stat.size,
            };
          });
        },
        async discard() {
          // Only the partial: an existing object at the key is untouched.
          await run(undefined, (client) => client.delete(staging, true));
        },
        mode: "offset",
        partSize:
          isObject(resumableOpts.multipart) && resumableOpts.multipart.partSize
            ? resumableOpts.multipart.partSize
            : 8 * 1024 * 1024,
        probe(): Promise<{ nextOffset: number }> {
          return run(undefined, async (client) => {
            try {
              const stat = await client.stat(staging);
              staged = stat.size;
            } catch {
              // No partial yet — start from the top.
              staged = 0;
            }

            return { nextOffset: staged };
          });
        },
        uploadAt({ offset, data, signal }): Promise<{ nextOffset: number }> {
          return run(signal, async (client) => {
            // append() writes at the server-side EOF, not at `offset` — so
            // verify the remote size still matches before appending. A
            // per-chunk retry after a partial append (or a lost success
            // reply) would otherwise append the whole chunk again, silently
            // corrupting the file with duplicated bytes. On a mismatch, skip
            // the write and report the server's real offset so the
            // orchestrator re-slices from there. A missing partial has no
            // bytes: that is where a fresh upload starts, and a mismatch for
            // one whose partial was removed, which would otherwise be stored
            // without its beginning.
            let current = 0;

            try {
              const stat = await client.stat(staging);
              current = stat.size;
            } catch (error) {
              if (mapSftpError(error).code !== "NotFound") {
                throw error;
              }
            }

            if (current !== offset) {
              staged = current;

              return { nextOffset: current };
            }

            await client.append(uint8ToBuffer(data), staging);
            staged = offset + data.byteLength;

            return { nextOffset: staged };
          });
        },
      };
    },
    get root() {
      return root;
    },
    signedUploadUrl(_key, _signOpts): Promise<SignedUpload> {
      return Promise.reject(
        new FilesError(
          "Unsupported",
          "sftp: signedUploadUrl() is not supported. SFTP has no presigned-upload concept — use upload(), or inject a pre-connected `client` for batch transfers."
        )
      );
    },
    upload(key, body: Body, options): Promise<UploadResult> {
      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither) — SFTP files have no
      // arbitrary-metadata or cache-header field.
      //
      // No `capabilities.uploadProgress`: ssh2-sftp-client's `step`
      // byte-progress callback is only wired into `fastPut`/`fastGet`
      // (local-file paths). The `put` form we use for Buffer/stream bodies
      // pipes through a write stream with no progress hook, so rather than
      // fake granular progress we leave it unset and let the Files wrapper
      // report generically (byte-level for stream bodies, start/finish for
      // buffered ones).
      const remote = keyToRemote(key);
      assertNotStagingPath("sftp", remote, key);

      return run(options?.signal, async (client) => {
        const { data, contentType, contentLength } = await normalizeBody(
          body,
          options?.contentType
        );

        await ensureParentDir(client, remote);

        // Direct write (not temp+rename): base SFTP `rename` fails when the
        // destination exists on many servers, which would break overwrite —
        // and overwrite is the expected upload semantics everywhere else.
        const input =
          data instanceof ReadableStream
            ? toNodeReadable(data, options?.signal)
            : uint8ToBuffer(data);

        try {
          await client.put(input, remote);
        } finally {
          // A refused upload leaves its source open, and locked.
          if (input instanceof Readable) {
            input.destroy();
          }
        }

        let size = contentLength;

        if (size === undefined) {
          const stat = await client.stat(remote);
          ({ size } = stat);
        }

        return { contentType, key, size } satisfies UploadResult;
      });
    },
    url(key, urlOpts): Promise<string> {
      // Validate the key (traversal guard) even though we don't connect.
      keyToRemote(key);

      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "sftp: `responseContentDisposition` is not supported. SFTP publicBaseUrl URLs are static HTTP-front URLs, with no signature in which to bind the override."
        );
      }

      if (publicBaseUrl) {
        return Promise.resolve(joinPublicUrl(publicBaseUrl, key));
      }

      throw new FilesError(
        "Unsupported",
        "sftp: url() requires `publicBaseUrl`. SFTP serves no HTTP and has no signing primitive; configure `publicBaseUrl` to point at an HTTP server fronting the same tree, or use download()."
      );
    },
  };

  return adapter;
};
