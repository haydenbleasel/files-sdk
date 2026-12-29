import { Buffer } from "node:buffer";
import { PassThrough, Readable, Writable } from "node:stream";
import type { ConnectionOptions as TLSConnectionOptions } from "node:tls";

import { Client } from "basic-ftp";
import type { FileInfo as FtpFileInfo } from "basic-ftp";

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
  existsByProbe,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
} from "../internal/core.js";
import { readEnv } from "../internal/env.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import { isNumber, isObject, isString } from "../internal/is.js";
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

export interface FtpAdapterOptions {
  /** FTP host. Falls back to `FTP_HOST`. */
  host?: string;
  /** Port. Falls back to `FTP_PORT`, then `21`. */
  port?: number;
  /** Username. Falls back to `FTP_USERNAME` (alias `FTP_USER`), then `anonymous`. */
  user?: string;
  /** Password. Falls back to `FTP_PASSWORD`. */
  password?: string;
  /**
   * FTPS over TLS. `true` is preferred explicit TLS (AUTH TLS); `"implicit"`
   * is legacy implicit TLS. Defaults to explicit TLS. Only `false` opts into
   * plaintext credentials and data. Falls back to `FTP_SECURE` ("true",
   * "implicit" or "false").
   */
  secure?: boolean | "implicit";
  /** TLS options forwarded to the secure connection (e.g. `rejectUnauthorized`). */
  secureOptions?: TLSConnectionOptions;
  /**
   * Remote base directory. Virtual keys resolve under it; keys that escape it
   * (e.g. `../etc/passwd`) throw `Invalid`. Defaults to `"."` (the login
   * directory). An absolute root (`/uploads`) yields absolute paths.
   */
  root?: string;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}`. When unset, `url()` throws: FTP serves no HTTP
   * and has no signing primitive.
   */
  publicBaseUrl?: string;
  /** Socket timeout in milliseconds for new connections (basic-ftp default 30s). */
  timeout?: number;
  /**
   * Pre-connected `basic-ftp` `Client`. When passed, the adapter reuses it for
   * every call and never opens or closes a connection — the caller owns the
   * socket lifecycle. The high-throughput path: connect once and inject rather
   * than paying a handshake per operation.
   */
  client?: Client;
}

export type FtpRaw = Client | { connect: () => Promise<Client> };

export type FtpAdapter = Adapter<FtpRaw> & { readonly root: string };

const DEFAULT_PORT = 21;

const LINE_BREAK = /[\r\n]/u;

export const mapFtpError = makeErrorMapper({
  codes: {
    conflict: new Set(["552", "553"]),
    // 450 ("file unavailable, e.g. busy") is transient, so it stays a
    // retryable Provider error rather than a definitive NotFound.
    notFound: new Set(["550", "551"]),
    unauthorized: new Set(["530", "532"]),
  },
  // basic-ftp's FTPError carries the numeric reply code on `.code`. Classify on
  // the stringified code; transport errors (ECONNREFUSED, timeouts) arrive as
  // plain Errors with a string code and fall through to Provider (retryable).
  extract: (cause) => {
    const e = isObject(cause) ? cause : undefined;

    return {
      ...(e && "code" in e && isNumber(e.code) && { code: String(e.code) }),
      ...(e && "message" in e && isString(e.message) && { message: e.message }),
    };
  },
  providerLabel: "FTP error",
});

// The numeric FTP reply code basic-ftp's FTPError carries, or undefined for a
// transport error (whose `.code` is a string like "ECONNRESET").
const ftpReplyCode = (cause: unknown): number | undefined =>
  isObject(cause) && "code" in cause && isNumber(cause.code)
    ? cause.code
    : undefined;

const REFUSED = /permission|denied/iu;

// Run a command that creates something on the server. 550 is FTP's catch-all
// "file unavailable", which reads as `NotFound`; when a write is what failed
// and the reply says so in words, it is a permission problem.
const createRemote = async <T>(command: () => Promise<T>): Promise<T> => {
  try {
    return await command();
  } catch (error) {
    if (
      ftpReplyCode(error) === 550 &&
      error instanceof Error &&
      REFUSED.test(error.message)
    ) {
      throw new FilesError("Unauthorized", error.message, error);
    }

    throw error;
  }
};

// Split a remote path into its directory and basename. dir is "" for a bare
// filename, "/" for a root-level file; base is the trailing segment.
interface RemotePathParts {
  base: string;
  dir: string;
}

const splitRemote = (remote: string): RemotePathParts => {
  const idx = remote.lastIndexOf("/");

  if (idx === -1) {
    return { base: remote, dir: "" };
  }

  return {
    base: remote.slice(idx + 1),
    dir: idx === 0 ? "/" : remote.slice(0, idx),
  };
};

const lastModMs = (date: Date | undefined): number | undefined => {
  if (!date) {
    return;
  }

  const ms = date.getTime();

  return Number.isFinite(ms) ? ms : undefined;
};

// Write `source` to `remote`, creating parent directories first. basic-ftp's
// `ensureDir` changes the working directory into the target, so we upload the
// basename there and then restore the original cwd — otherwise a reused
// (injected) connection would resolve later paths against the wrong directory.
// Connect-per-op closes the socket anyway, so the restore is only a no-op cost
// there.
const uploadInto = async (
  client: Client,
  remote: string,
  source: Readable
): Promise<void> => {
  const { dir, base } = splitRemote(remote);

  if (!dir) {
    await createRemote(() => client.uploadFrom(source, remote));

    return;
  }

  const savedCwd = await client.pwd();

  // `ensureDir` walks the tree one `cd`/`mkdir` at a time, so a failure
  // partway through leaves the cwd somewhere inside it — it has to sit inside
  // the try so the restore still runs.
  try {
    await createRemote(() => client.ensureDir(dir));
    await createRemote(() => client.uploadFrom(source, base));
  } finally {
    await client.cd(savedCwd);
  }
};

// Create `dir` (and its ancestors) without leaving the working directory
// changed — for the paths that don't upload into it afterwards (rename,
// resumable APPE). See `uploadInto` for why the restore is in a `finally`.
const ensureDirRestoringCwd = async (
  client: Client,
  dir: string
): Promise<void> => {
  const savedCwd = await client.pwd();

  try {
    await createRemote(() => client.ensureDir(dir));
  } finally {
    await client.cd(savedCwd);
  }
};

// Whether `remote` still shows up as a file in its parent directory's listing.
// A parent that is itself missing (550) means the file can't be there either.
const listedInParent = async (
  client: Client,
  remote: string
): Promise<boolean> => {
  const { dir, base } = splitRemote(remote);
  let entries: FtpFileInfo[];

  try {
    entries = await client.list(dir);
  } catch (error) {
    if (ftpReplyCode(error) === 550) {
      return false;
    }

    throw error;
  }

  return entries.some((entry) => entry.name === base && !entry.isDirectory);
};

// Whether `remote` currently holds a file (not a directory, not nothing).
// SIZE answers for a file; any FTP error reply to it — a directory and a
// missing path both get the catch-all 550, and some servers refuse or lack the
// command — is settled by the parent's listing instead. A transport failure
// propagates.
const isFileAt = async (client: Client, remote: string): Promise<boolean> => {
  try {
    await client.size(remote);

    return true;
  } catch (error) {
    if (ftpReplyCode(error) === undefined) {
      throw error;
    }

    return await listedInParent(client, remote);
  }
};

// Idempotent DELE. 550 is FTP's catch-all "file unavailable": it answers a
// missing file, but also "permission denied" and "not a plain file". Only a
// file that is really gone is a no-op; one still listed after a 550 means the
// server refused the delete, which surfaces as Unauthorized. Every other reply
// (450 busy, 530 not logged in, …) and every transport error propagates.
// (basic-ftp's `remove(path, true)` would swallow *every* FTP error reply.)
const removeIfPresent = async (
  client: Client,
  remote: string
): Promise<void> => {
  try {
    await client.remove(remote);
  } catch (error) {
    if (ftpReplyCode(error) !== 550) {
      throw error;
    }

    if (await listedInParent(client, remote)) {
      const reply = error instanceof Error ? error.message : String(error);
      throw new FilesError(
        "Unauthorized",
        `ftp: the server refused to delete ${remote}: ${reply}`,
        error
      );
    }
  }
};

// RNFR/RNTO `from` over `to` (a resumable upload's staged partial, or a
// `move()` source). Unix servers replace an existing target atomically; others
// (IIS among them) refuse with a permanent 5xx while the target exists. On that
// refusal, and only while the source is still in place, remove the target and
// rename again — the one window where the key is briefly absent. If that second
// rename fails too, the source is left intact. Paths a server may read as one
// name (`A.txt` and `a.txt`) never take the fallback: there the "target" is the
// source itself, and deleting it would lose the file.
const renameOver = async (
  client: Client,
  from: string,
  to: string
): Promise<void> => {
  try {
    await client.rename(from, to);
  } catch (error) {
    const code = ftpReplyCode(error);

    if (code === undefined || code < 500 || mayBeSameFile(from, to)) {
      throw error;
    }

    try {
      await client.size(from);
    } catch {
      // The source is gone (or unreadable): the target isn't what's in the
      // way, so don't touch it.
      throw error;
    }

    await removeIfPresent(client, to);
    await client.rename(from, to);
  }
};

/* oxlint-disable promise/prefer-await-to-callbacks -- basic-ftp downloads into a Node Writable, whose write API is callback-based. */
const downloadToBuffer = async (
  client: Client,
  remote: string,
  startAt?: number
): Promise<Buffer> => {
  const chunks: Buffer[] = [];

  const sink = new Writable({
    write(chunk: Buffer, _enc, cb) {
      chunks.push(Buffer.from(chunk));
      cb();
    },
  });

  // `startAt` issues a REST command so the transfer begins at that byte offset
  // (used for ranged reads); omitted, it downloads from the start.
  await client.downloadTo(sink, remote, startAt);

  return Buffer.concat(chunks);
};

// basic-ftp ends the stream it downloads into when the data connection closes,
// which is before the server says whether it sent the whole file. This feeds
// `pass` without ending it, so that the caller can wait for the reply.
const feed = (pass: PassThrough): Writable => {
  const sink = new Writable({
    write(chunk: Buffer, encoding, cb) {
      pass.write(chunk, encoding, cb);
    },
  });

  // A reader that goes away has to fail the transfer too.
  pass.once("close", () => sink.destroy());

  return sink;
};
/* oxlint-enable promise/prefer-await-to-callbacks */

// Remote path to list a child directory during the walk (the recovered key is
// tracked separately, so this only feeds the next list() call).
const childListPath = (dir: string, name: string): string => {
  if (dir === "" || dir === ".") {
    return name;
  }

  return dir === "/" ? `/${name}` : `${dir}/${name}`;
};

// A FIFO mutex. `acquire()` resolves once every earlier holder has released,
// with that turn's `release` (idempotent, so an abort path and a `finally` can
// both call it). A holder that fails still releases, so the queue never wedges.
const createLock = (): (() => Promise<() => void>) => {
  let held = false;
  const waiters: (() => void)[] = [];

  const handOver = (): void => {
    const next = waiters.shift();

    if (next) {
      // Still held: the turn passes straight to the next waiter.
      next();
    } else {
      held = false;
    }
  };

  return async () => {
    if (held) {
      // oxlint-disable-next-line promise/avoid-new -- woken by the previous holder's release, which isn't a promise.
      await new Promise<void>((resolve) => {
        waiters.push(resolve);
      });
    }

    held = true;
    let released = false;

    return () => {
      if (!released) {
        released = true;
        handOver();
      }
    };
  };
};

/**
 * `body`, ending early once `signal` aborts. An injected client can't have its
 * command cut short, and an upload whose source has stalled would keep it (and
 * every call queued behind it) waiting forever. Ending the transfer, rather
 * than breaking it, keeps the server's replies in step for the next command.
 *
 * @yields {Uint8Array} each chunk of `body`, up to the abort.
 */
const untilAborted = async function* untilAborted(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal
): AsyncGenerator<Uint8Array> {
  const reader = body.getReader();
  const aborted = Promise.withResolvers<null>();
  const onAbort = (): void => aborted.resolve(null);

  signal.addEventListener("abort", onAbort, { once: true });

  try {
    while (!signal.aborted) {
      // oxlint-disable-next-line eslint/no-await-in-loop -- chunks are read in order
      const next = await Promise.race([reader.read(), aborted.promise]);

      if (!next || next.done) {
        break;
      }

      yield next.value;
    }
  } finally {
    // The signal can be long-lived (a constructor-level one, say).
    signal.removeEventListener("abort", onAbort);
    // Not awaited: a source that stalled may never finish cancelling either.
    reader.cancel(signal.reason).catch(() => null);
  }
};

const toUploadSource = (
  data: Uint8Array | ReadableStream<Uint8Array>,
  signal: AbortSignal | undefined
): Readable => {
  if (!(data instanceof ReadableStream)) {
    return Readable.from(uint8ToBuffer(data));
  }

  return signal
    ? Readable.from(untilAborted(data, signal))
    : toNodeReadable(data);
};

// One borrowed connection. `release` hands it back once it's idle: it closes an
// owned connection and unlocks an injected one. `interrupt` cuts an in-flight
// command short on abort: it closes an owned connection; an injected client
// can't be interrupted without killing the caller's socket, so it stays locked
// until its command settles (which `untilAborted` hurries along for an upload).
interface Lease {
  client: Client;
  interrupt: () => void;
  release: () => void;
}

type Resolved = { injected: Client } | { access: () => Promise<Client> };

const resolveSecure = (
  option: FtpAdapterOptions["secure"]
): boolean | "implicit" => {
  if (option === undefined) {
    const mode = readEnv("FTP_SECURE");

    if (mode === undefined || mode === "true") {
      return true;
    }

    if (mode === "false") {
      return false;
    }

    if (mode === "implicit") {
      return mode;
    }
  } else if (option === true || option === false || option === "implicit") {
    return option;
  }

  throw new FilesError(
    "Invalid",
    'ftp: secure or FTP_SECURE must be true, false or "implicit"'
  );
};

const resolveConnection = (opts: FtpAdapterOptions): Resolved => {
  if (opts.client) {
    return { injected: opts.client };
  }

  const host = opts.host ?? readEnv("FTP_HOST");

  if (!host) {
    throw new FilesError(
      "Invalid",
      "ftp adapter: missing connection. Pass `host` (and `user` / `password`), set FTP_HOST / FTP_USERNAME / FTP_PASSWORD, or pass a pre-connected `client`."
    );
  }

  const envPort = readEnv("FTP_PORT");
  const secure = resolveSecure(opts.secure);
  const user = opts.user ?? readEnv("FTP_USERNAME") ?? readEnv("FTP_USER");
  const password = opts.password ?? readEnv("FTP_PASSWORD");

  const accessConfig = {
    host,
    port:
      opts.port ?? (envPort ? parsePort("FTP_PORT", envPort) : DEFAULT_PORT),
    ...(user && { user }),
    ...(password && { password }),
    secure,
    ...(opts.secureOptions && { secureOptions: opts.secureOptions }),
  };

  const access = async (): Promise<Client> => {
    const client = new Client(opts.timeout);

    try {
      await client.access(accessConfig);
    } catch (error) {
      // A failed connect/login still holds a control socket — close it, or
      // every failed (and retried) attempt leaks one.
      client.close();
      throw error;
    }

    return client;
  };

  return { access };
};

// Last-modified is an optional MDTM probe; many servers don't support it, so
// a failure just yields `undefined` rather than failing the whole call.
const tryLastMod = async (
  client: Client,
  remote: string
): Promise<number | undefined> => {
  try {
    return lastModMs(await client.lastMod(remote));
  } catch {
    // MDTM unsupported by this server — leave last-modified undefined.
  }
};

export const ftp = (opts: FtpAdapterOptions = {}): FtpAdapter => {
  const resolved = resolveConnection(opts);
  const root = opts.root ?? ".";
  const { publicBaseUrl } = opts;

  // Directory to start list() from: the configured root, defaulting to "."
  // (the login directory).
  const remoteRoot = (() => {
    const inner = trimSlashes(root === "." ? "" : root);

    if (!inner) {
      return root.startsWith("/") ? "/" : ".";
    }

    return root.startsWith("/") ? `/${inner}` : inner;
  })();

  // FTP is a line protocol: a CR or LF in a path would end the command, and
  // basic-ftp refuses to send one. Before 6.2.3 that refusal could throw from
  // inside a socket handler (an uncaught exception on a ranged download), and
  // since then it rejects as a retryable error that still closes the
  // connection. Refuse the key here instead, so every supported basic-ftp
  // version fails the same deterministic way, before any command is sent.
  const keyToRemote = (key: string): string => {
    if (LINE_BREAK.test(key)) {
      throw new FilesError(
        "Invalid",
        `ftp: key must not contain line breaks: ${JSON.stringify(key)}`
      );
    }

    return joinRemotePath(root, key);
  };

  // An FTP control connection runs one command at a time: basic-ftp closes the
  // whole connection when a second task starts while one is running. Owned
  // connections are per-operation, but an injected client is shared by every
  // call — concurrent `head`s, the core's bulk fan-out — so its operations
  // queue here, each holding the client until its last command settles.
  const lockInjected = createLock();

  const acquire = async (): Promise<Lease> => {
    if ("injected" in resolved) {
      // The caller owns the connection lifecycle: never close it.
      return {
        client: resolved.injected,
        interrupt: () => {
          // Nothing to cut short without breaking the caller's connection.
        },
        release: await lockInjected(),
      };
    }

    const client = await resolved.access();
    let released = false;

    const close = (): void => {
      if (released) {
        return;
      }

      released = true;

      try {
        client.close();
      } catch {
        // best-effort: a close failure must not mask the operation result.
      }
    };

    return { client, interrupt: close, release: close };
  };

  // Connect/login failures go through the same mapper as operation errors, so
  // a rejected login (530) is Unauthorized rather than a retryable Provider.
  // A call whose signal fired while it waited for an injected client's turn
  // gives the turn straight back: the caller has already been rejected.
  const acquireMapped = async (
    signal: AbortSignal | undefined
  ): Promise<Lease> => {
    let lease: Lease;

    try {
      lease = await acquire();
    } catch (error) {
      throw mapFtpError(error);
    }

    if (signal?.aborted) {
      lease.release();
      throw abortError(signal.reason);
    }

    return lease;
  };

  const run = async <T>(
    signal: AbortSignal | undefined,
    fn: (client: Client) => Promise<T>
  ): Promise<T> => {
    const { client, interrupt, release } = await acquireMapped(signal);
    signal?.addEventListener("abort", interrupt, { once: true });

    try {
      return await fn(client);
    } catch (error) {
      throw mapFtpError(error);
    } finally {
      signal?.removeEventListener("abort", interrupt);
      release();
    }
  };

  const adapter: FtpAdapter = {
    capabilities: {
      delimiter: "any",
      // `url(key)` returns a permanent `publicBaseUrl` front URL when one is
      // configured.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // No server-side copy — `copy()` round-trips the bytes through the
      // client.
      serverSideCopy: false,
      // FTP serves no HTTP and has no signing primitive — `url()` returns a
      // `publicBaseUrl` front URL when configured, else throws.
      signedUrl: { supported: false },
      // `upload()` reports byte progress itself via basic-ftp's
      // `trackProgress`.
      uploadProgress: true,
    },
    async copy(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);
      assertNotStagingPath("ftp", toRemote, to);
      await run(opts2?.signal, async (client) => {
        // No server-side copy in FTP: download the bytes, then re-upload.
        // Download happens first, while cwd is still the login dir; ensureDir
        // (which changes cwd) only runs for the upload leg.
        const buf = await downloadToBuffer(client, fromRemote);
        await uploadInto(client, toRemote, Readable.from(buf));
      });
    },
    async delete(key, opts2) {
      const remote = keyToRemote(key);
      await run(opts2?.signal, async (client) => {
        // Idempotent for a missing file only; see `removeIfPresent`.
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
      // One connection, sequential deletes — a socket per key (the default
      // fan-out) would trip FTP servers' per-IP connection limits. Once the
      // signal aborts the core has already reported these keys, so stop
      // before the next delete rather than keep going behind its result.
      await run(signal, async (client) => {
        for (const key of keys) {
          throwIfAborted(signal);

          try {
            // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- single FTP control connection cannot multiplex; concurrent removes would corrupt the protocol, and stopOnError early-exits
            await removeIfPresent(client, keyToRemote(key));
            deleted.push(key);
          } catch (error) {
            errors.push({ error: mapFtpError(error), key });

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

      if (range) {
        // Ranged reads use FTP's REST offset to begin at `range.start`, then
        // slice to `range.end` client-side: the protocol has no "stop at byte",
        // so a bounded end reads to EOF and trims the tail (an open-ended range
        // transfers only the bytes from the offset on). Buffered for both `as`
        // values — FTP's plain download already buffers — keeping the REST +
        // slice logic in one place.
        return run(downloadOpts?.signal, async (client) => {
          const buf = await downloadToBuffer(client, remote, range.start);

          let bytes = new Uint8Array(
            buf.buffer,
            buf.byteOffset,
            buf.byteLength
          );

          if (range.end !== undefined) {
            bytes = bytes.subarray(0, range.end - range.start + 1);
          }

          const lastModified = await tryLastMod(client, remote);

          return createStoredFile(
            {
              contentType: inferTypeFromName(key),
              key,
              ...(lastModified !== undefined && { lastModified }),
              size: bytes.byteLength,
            },
            { data: bytes, kind: "buffer" }
          );
        });
      }

      if (downloadOpts?.as === "stream") {
        // The stream outlives this method, so we bypass `run`'s finally and
        // hand the connection back once the transfer settles — which, for a
        // shared injected client, is what lets the next queued call run. An
        // unread stream back-pressures the transfer, so it holds the client
        // until it is consumed or cancelled.
        const { signal } = downloadOpts;
        const { client, interrupt, release } = await acquireMapped(signal);
        const pass = new PassThrough();

        // Destroying `pass` fails basic-ftp's pipe, so the transfer below
        // settles (and releases) on abort or cancel too.
        const onAbort = (): void => {
          pass.destroy();
          interrupt();
        };

        signal?.addEventListener("abort", onAbort, { once: true });

        try {
          const size = await client.size(remote);
          const lastModified = await tryLastMod(client, remote);
          // An abort can't cut a command short on an injected client, so it
          // may have fired during the two above. The caller is already
          // rejected and nobody would ever read the stream, which would hold
          // the client for good: give it back instead of starting.
          throwIfAborted(signal);

          // Detach from the signal once the stream settles: it can be a
          // long-lived (e.g. constructor-level) signal, and a listener left
          // behind would pin this connection and stream for its lifetime.
          const cleanup = (): void => {
            signal?.removeEventListener("abort", onAbort);
            interrupt();
          };

          pass.once("end", cleanup);
          pass.once("error", cleanup);
          pass.once("close", cleanup);

          // Kick off the transfer without awaiting; basic-ftp pipes the data
          // socket into `pass` and resolves when it completes. It rejects with
          // `FTPError` or a Node system error, both `Error` instances. The
          // reader only sees the end of the file once the server confirms it.
          const transfer = async (): Promise<void> => {
            try {
              await client.downloadTo(feed(pass), remote);
              pass.end();
            } catch (error) {
              pass.destroy(error instanceof Error ? error : undefined);
            } finally {
              release();
            }
          };

          // oxlint-disable-next-line typescript/no-floating-promises -- fire-and-forget: `transfer` never rejects; errors surface on the returned stream.
          transfer();

          return createStoredFile(
            {
              contentType: inferTypeFromName(key),
              key,
              ...(lastModified !== undefined && { lastModified }),
              size,
            },
            {
              factory: () => toWebStream(pass),
              kind: "stream",
            }
          );
        } catch (error) {
          signal?.removeEventListener("abort", onAbort);
          release();
          throw mapFtpError(error);
        }
      }

      return run(downloadOpts?.signal, async (client) => {
        const buf = await downloadToBuffer(client, remote);
        // oxlint-disable-next-line react-doctor/server-sequential-independent-await -- single FTP control connection cannot multiplex; these commands must run one at a time
        const lastModified = await tryLastMod(client, remote);

        const bytes = new Uint8Array(
          buf.buffer,
          buf.byteOffset,
          buf.byteLength
        );

        return createStoredFile(
          {
            contentType: inferTypeFromName(key),
            key,
            ...(lastModified !== undefined && { lastModified }),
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
            await client.size(remote);
          }),
        mapFtpError
      );
    },
    head(key, opts2?: OperationOptions): Promise<FileInfo> {
      const remote = keyToRemote(key);

      return run(opts2?.signal, async (client) => {
        const size = await client.size(remote);
        // oxlint-disable-next-line react-doctor/server-sequential-independent-await -- single FTP control connection cannot multiplex; these commands must run one at a time
        const lastModified = await tryLastMod(client, remote);

        return {
          contentType: inferTypeFromName(key),
          key,
          ...(lastModified !== undefined && { lastModified }),
          size,
        };
      });
    },
    list(options?: ListOptions): Promise<ListResult> {
      return run(options?.signal, async (client) => {
        const wanted = options?.prefix ?? "";
        const keys: string[] = [];
        const meta = new Map<string, { size: number; lastModified?: number }>();

        const walk = async (dir: string, prefix: string): Promise<void> => {
          let entries: FtpFileInfo[];

          try {
            entries = await client.list(dir);
          } catch (error) {
            // A subdirectory that vanished between its parent's listing and
            // this one is skipped rather than ending the whole walk. The
            // root (empty prefix) propagates to the handler below.
            if (prefix && mapFtpError(error).code === "NotFound") {
              return;
            }

            throw error;
          }

          for (const entry of entries) {
            if (entry.isSymbolicLink) {
              // Skip symlinks: following them risks loops and root escapes.
              continue;
            }

            const childKey = prefix ? `${prefix}/${entry.name}` : entry.name;

            if (entry.isDirectory) {
              if (canHoldPrefix(childKey, wanted)) {
                // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- recursive walk over a single FTP control connection that cannot multiplex
                await walk(childListPath(dir, entry.name), childKey);
              }
            } else if (isStagingPath(entry.name)) {
              // An in-progress resumable upload's partial, not an object.
              continue;
            } else {
              keys.push(childKey);
              meta.set(childKey, {
                ...(lastModMs(entry.modifiedAt) !== undefined && {
                  lastModified: lastModMs(entry.modifiedAt),
                }),
                size: entry.size,
              });
            }
          }
        };

        try {
          await walk(remoteRoot, "");
        } catch (error) {
          // An empty/nonexistent root lists as empty, matching the fs adapter.
          if (mapFtpError(error).code === "NotFound") {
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
      });
    },
    async move(from, to, opts2) {
      const fromRemote = keyToRemote(from);
      const toRemote = keyToRemote(to);
      assertNotStagingPath("ftp", toRemote, to);

      if (fromRemote === toRemote) {
        // Two spellings of one path (`a//b`, `a/./b`): a no-op, like moving a
        // key onto itself.
        return;
      }

      await run(opts2?.signal, async (client) => {
        // RNFR/RNTO renames a directory with everything under it. A directory
        // is not an object (`head` reports it as NotFound), so neither is its
        // move — and a missing source is settled here too, before a parent
        // folder is created for a destination that will never arrive.
        if (!(await isFileAt(client, fromRemote))) {
          throw new FilesError("NotFound", `ftp: no file at ${from}`);
        }

        // Native rename — no body round-trip. RNFR/RNTO won't create the
        // destination's parent, so ensure it first (ensureDir changes cwd, so
        // restore it) and then rename relative to the login dir like every
        // other path here. An existing destination is overwritten, as on
        // every other adapter: `renameOver` falls back to delete-then-rename
        // on servers (IIS among them) that refuse to replace it.
        const { dir } = splitRemote(toRemote);

        if (dir && dir !== "." && dir !== "/") {
          await ensureDirRestoringCwd(client, dir);
        }

        await renameOver(client, fromRemote, toRemote);
      });
    },
    name: "ftp",
    get raw(): FtpRaw {
      if ("injected" in resolved) {
        return resolved.injected;
      }

      return { connect: resolved.access };
    },
    resumableUpload(key, resumableOpts): OffsetResumableDriver {
      const remote = keyToRemote(key);
      assertNotStagingPath("ftp", remote, key);
      // Chunks append to a staging file next to the target, renamed over it
      // only by `complete()`: the existing object stays intact (and readable)
      // until then, a paused or crashed upload never shows up as a truncated
      // object, and `discard()` only removes the partial. The path derives
      // from the key alone, so a resume in another process finds it.
      const staging = `${remote}${RESUMABLE_STAGING_SUFFIX}`;

      return {
        adopt(session: ResumableUploadSession) {
          if (session.provider !== "ftp") {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on an ftp adapter.`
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
            // APPE won't create the destination's parent (plain upload()
            // gets it from ensureDir), so create it here or the first chunk
            // fails with a 550 that surfaces as a bogus NotFound.
            const { dir } = splitRemote(remote);

            if (dir && dir !== "." && dir !== "/") {
              await ensureDirRestoringCwd(client, dir);
            }

            // Clear any stale partial so appended chunks build a fresh file.
            await removeIfPresent(client, staging);
          });

          return { key, provider: "ftp" };
        },
        complete(_parts, callOpts): Promise<UploadResult> {
          return run(undefined, async (client) => {
            const committed: UploadResult = {
              contentType: inferTypeFromName(key),
              key,
              size: await client.size(staging),
            };

            await renameOver(client, staging, remote);
            callOpts?.onCommitted?.(committed);
            const lastModified = await tryLastMod(client, remote);

            return {
              ...committed,
              ...(lastModified !== undefined && { lastModified }),
            };
          });
        },
        async discard() {
          // Only the partial: an existing object at the key is untouched.
          await run(undefined, (client) => removeIfPresent(client, staging));
        },
        mode: "offset",
        partSize:
          isObject(resumableOpts.multipart) && resumableOpts.multipart.partSize
            ? resumableOpts.multipart.partSize
            : 8 * 1024 * 1024,
        probe(): Promise<{ nextOffset: number }> {
          return run(undefined, async (client) => {
            try {
              return { nextOffset: await client.size(staging) };
            } catch {
              // No partial yet (or server lacks SIZE) — start from the top.
              return { nextOffset: 0 };
            }
          });
        },
        uploadAt({ offset, data, signal }): Promise<{ nextOffset: number }> {
          return run(signal, async (client) => {
            // APPE writes at the server-side EOF, not at `offset` — so verify
            // the remote size still matches before appending. A per-chunk
            // retry after a partial append (or a lost success reply) would
            // otherwise append the whole chunk again, silently corrupting the
            // file with duplicated bytes. On a mismatch, skip the write and
            // report the server's real offset so the orchestrator re-slices
            // from there. A missing partial has no bytes: that is where a
            // fresh upload starts, and a mismatch for one whose partial was
            // removed, which would otherwise be stored without its beginning.
            let current = 0;

            try {
              current = await client.size(staging);
            } catch (error) {
              if (mapFtpError(error).code !== "NotFound") {
                throw error;
              }
            }

            if (current !== offset) {
              return { nextOffset: current };
            }

            await createRemote(() =>
              client.appendFrom(Readable.from(uint8ToBuffer(data)), staging)
            );

            return { nextOffset: offset + data.byteLength };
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
          "ftp: signedUploadUrl() is not supported. FTP has no presigned-upload concept — use upload(), or inject a pre-connected `client` for batch transfers."
        )
      );
    },
    upload(key, body: Body, options): Promise<UploadResult> {
      // `metadata` / `cacheControl` are rejected centrally by the Files wrapper
      // (this adapter advertises neither) — FTP files have no arbitrary-metadata
      // or cache-header field.
      const remote = keyToRemote(key);
      assertNotStagingPath("ftp", remote, key);

      return run(options?.signal, async (client) => {
        const { data, contentType, contentLength } = await normalizeBody(
          body,
          options?.contentType
        );

        const source = toUploadSource(data, options?.signal);

        const report = options?.onProgress;

        if (report) {
          // trackProgress is client-wide and resets its byte counter on each
          // call; scope it to this transfer and stop tracking afterwards.
          client.trackProgress((info: { bytesOverall: number }) =>
            report(
              contentLength === undefined
                ? { loaded: info.bytesOverall }
                : { loaded: info.bytesOverall, total: contentLength }
            )
          );
        }

        try {
          await uploadInto(client, remote, source);
        } finally {
          // A refused upload leaves its source open, and locked.
          source.destroy();

          if (report) {
            client.trackProgress();
          }
        }

        let size = contentLength;

        if (size === undefined) {
          // Unknown-length stream: ask the server for the authoritative size.
          // cwd is restored to the login dir, so size the full remote path.
          size = await client.size(remote);
        }

        return { contentType, key, size } satisfies UploadResult;
      });
    },
    url(key, urlOpts): Promise<string> {
      // Validate the key (traversal guard) even though we don't connect.
      keyToRemote(key);

      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "ftp: `responseContentDisposition` is not supported. FTP publicBaseUrl URLs are static HTTP-front URLs, with no signature in which to bind the override."
        );
      }

      if (publicBaseUrl) {
        return Promise.resolve(joinPublicUrl(publicBaseUrl, key));
      }

      throw new FilesError(
        "Unsupported",
        "ftp: url() requires `publicBaseUrl`. FTP serves no HTTP and has no signing primitive; configure `publicBaseUrl` to point at an HTTP server fronting the same tree, or use download()."
      );
    },
  };

  return adapter;
};
