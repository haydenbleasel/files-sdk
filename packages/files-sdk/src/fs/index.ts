import { createHash, randomUUID } from "node:crypto";
import type { Hash } from "node:crypto";
import {
  close,
  closeSync,
  constants as fsConstants,
  createReadStream,
  fstat,
  open,
  readFile,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
// oxlint-disable-next-line sonarjs/no-wildcard-import -- namespace import of node:fs/promises; many members (readdir/stat/rename/mkdir/...) are used.
import * as fsp from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

import type {
  Adapter,
  Body,
  FileInfo,
  ListResult,
  OffsetResumableDriver,
  ResumableUploadSession,
  SignedUpload,
  UploadResult,
} from "../index.js";
import {
  collectStream,
  DEFAULT_CONTENT_TYPE,
  existsByProbe,
  joinPublicUrl,
  rangedSize,
} from "../internal/core.js";
import { defineAdapter } from "../internal/define-adapter.js";
import { FilesError, dispositionUnsupported } from "../internal/errors.js";
import type { ProviderFilesErrorCode } from "../internal/errors.js";
import { foldName } from "../internal/fold-name.js";
import { isNumber, isObject, isString } from "../internal/is.js";
import { resolvedKeySegments } from "../internal/key-prefix.js";
import { createKeyedQueue } from "../internal/keyed-queue.js";
import { toWebStream } from "../internal/node-stream.js";
import { throwIfAborted } from "../internal/retry.js";
import { createStoredFile } from "../internal/stored-file.js";
import {
  canHoldPrefix,
  compareKeys,
  pageKeyList,
} from "../internal/walk-paginate.js";

export interface FsAdapterOptions {
  /**
   * Absolute or relative directory the adapter manages. Created on first
   * upload if it doesn't exist. All operations are scoped to this root —
   * keys that resolve outside it (e.g. `../etc/passwd`) throw `Invalid`.
   */
  root: string;
  /**
   * Optional URL prefix for `url()`. When set, `url(key)` returns
   * `${urlBaseUrl}/${key}` — useful when a dev server (Next.js `/public`
   * mount, `serve-static`, etc.) is exposing the same root. When unset,
   * `url()` returns a `file://` URL — appropriate for CLIs/tests, not
   * for browsers.
   */
  urlBaseUrl?: string;
}

export type FsAdapter = Adapter<{ root: string }> & { readonly root: string };

const SIDECAR_SUFFIX = ".meta.json";

// Partial body of an in-progress resumable upload. Reserved like the sidecar:
// `walk()` skips it so a paused upload's partial never surfaces in `list()`,
// and `resolveKeyPath` rejects keys that would land on one.
const RESUMABLE_SUFFIX = ".fls-part";

// Staging file for an in-flight `upload()` (body and sidecar are both written
// here first, then renamed into place). Reserved like the other two so a
// crash between write and rename — or a `list()` racing an upload — never
// surfaces a half-written body as an object.
const TEMP_SUFFIX = ".fls-tmp";
const ETAG_HEX_LEN = 16;
const HASH_PIECE_BYTES = 1024 * 1024;

// How long a lock file counts. A commit holds one for two renames, so an older
// one was left by a process that died in between.
const LOCK_STALE_MS = 10_000;

// Bounds the reads of a pair that never settles: the lock of a process that
// has just died, or a network filesystem that numbers a file anew each time.
const MAX_PAIR_READS = 50;

// Longer than the clock behind a file's change time takes to tick: 10ms at most
// on Linux. A rename after this long gives the file a new change time.
const CHANGE_TICK_MS = 20;

// Bounds the tries at a path that `realpath` can't find and `stat` can, in case
// it isn't being replaced (Bun's `realpath` needs `/proc`).
const MAX_REALPATH_TRIES = 50;

interface Sidecar {
  /**
   * The body this was written for, as {@link bodyIdOf} names it. Absent from
   * sidecars older versions wrote.
   */
  body?: string;
  contentType: string;
  cacheControl?: string;
  metadata?: Record<string, string>;
  etag: string;
  lastModified: number;
}

const errorCode = (cause: unknown): string | undefined => {
  if (isObject(cause) && "code" in cause && isString(cause.code)) {
    return cause.code;
  }

  return undefined;
};

// A directory sitting where a write needs a file (an `upload`/`copy`/`move` to
// a key that is a folder) fails the same way on every attempt, so it maps to
// `Conflict` (permanent) rather than a retryable `Provider`. Reads never get
// here for a directory: `statFile` reports it as `NotFound` first.
// `ELOOP` is what an `O_NOFOLLOW` open answers for a symlink sitting at the
// path: as permanent as a directory there.
const CONFLICT_CODES = new Set([
  "EEXIST",
  "EISDIR",
  "ELOOP",
  "ENOTEMPTY",
  "ERR_FS_EISDIR",
]);

const classifyFsError = (code: string | undefined): ProviderFilesErrorCode => {
  if (code === "ENOENT" || code === "ENOTDIR") {
    return "NotFound";
  }

  if (code === "EACCES" || code === "EPERM") {
    return "Unauthorized";
  }

  if (code !== undefined && CONFLICT_CODES.has(code)) {
    return "Conflict";
  }

  return "Provider";
};

const DEFAULT_MESSAGES: Record<ProviderFilesErrorCode, string> = {
  Conflict: "Conflict",
  NotFound: "Not found",
  Provider: "fs error",
  Unauthorized: "Unauthorized",
};

export const mapFsError = (cause: unknown): FilesError => {
  if (cause instanceof FilesError) {
    return cause;
  }

  const code = classifyFsError(errorCode(cause));

  const message =
    cause instanceof Error
      ? cause.message
      : (DEFAULT_MESSAGES[code] ?? String(cause));

  return new FilesError(code, message, cause);
};

const stringBodyEncoder = new TextEncoder();

// Stream bodies are drained with `collectStream` in `upload()`, so this
// helper only sees the bytes-shaped variants.
type NonStreamBody = Exclude<Body, ReadableStream<Uint8Array>>;

const bodyToBytes = async (body: NonStreamBody): Promise<Uint8Array> => {
  if (isString(body)) {
    return stringBodyEncoder.encode(body);
  }

  if (body instanceof Uint8Array) {
    return body;
  }

  if (body instanceof ArrayBuffer) {
    return new Uint8Array(body);
  }

  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  }

  return new Uint8Array(await body.arrayBuffer());
};

const defaultContentType = (body: Body, override?: string): string => {
  if (override) {
    return override;
  }

  if (isString(body)) {
    return "text/plain; charset=utf-8";
  }

  if (body instanceof Blob && body.type) {
    return body.type;
  }

  return DEFAULT_CONTENT_TYPE;
};

const etagOf = (sha1: Hash): string =>
  `"${sha1.digest("hex").slice(0, ETAG_HEX_LEN)}"`;

const sha1Etag = (bytes: Uint8Array): string =>
  etagOf(createHash("sha1").update(bytes));

// True when `resolved`'s final segment lands on a reserved sidecar path.
// We compare the basename the way a lenient filesystem resolves names (see
// `foldName`), so re-cased, dot-padded, or look-alike variants such as
// `x.META.JSON`, `x.meta.json.`, or `x.meta.j\u017Fon` (a long s) can't slip a
// body onto another key's sidecar. Operating on the resolved basename (not the
// raw key) also folds away `..` and trailing-slash dodges like `x.meta.json/`.
const aliasesSidecarPath = (resolved: string): boolean => {
  const name = foldName(path.basename(resolved));

  return (
    name.endsWith(SIDECAR_SUFFIX) ||
    name.endsWith(RESUMABLE_SUFFIX) ||
    name.endsWith(TEMP_SUFFIX)
  );
};

// `path.resolve` collapses `..` segments, so a key like
// `../../etc/passwd` resolves outside `root`. We compare the resolved path
// against `root` to reject those before any fs operation runs. Without
// this check, `download("../../../etc/passwd")` would happily exfiltrate
// from the host filesystem. Every rejection here is `Invalid` (so `permanent`):
// the same key fails the same way on every attempt, so `retries` must not
// re-send it.
const resolveKeyPath = (root: string, key: string): string => {
  const resolved = path.resolve(root, key);
  const rootWithSep = root.endsWith(path.sep) ? root : root + path.sep;

  if (resolved !== root && !resolved.startsWith(rootWithSep)) {
    throw new FilesError(
      "Invalid",
      `fs: key escapes adapter root: ${JSON.stringify(key)}`
    );
  }

  // Disallow keys that map directly to the root (empty segment after
  // resolve) — there's no meaningful body at the root path itself.
  if (resolved === root) {
    throw new FilesError(
      "Invalid",
      "fs: key resolves to the adapter root directory"
    );
  }

  // `path.resolve` also drops a trailing separator and folds a final `.` or
  // `..`, so `dir/`, `dir/.`, and `dir/x/..` would all land on the file
  // `dir` — `upload("dir/")` writing a file named `dir`, `delete("a.txt/")`
  // removing `a.txt`. A key in that shape names a folder, never an object.
  const lastSegment = key.split(path.sep === "\\" ? /[/\\]/u : "/").at(-1);

  if (lastSegment === "" || lastSegment === "." || lastSegment === "..") {
    throw new FilesError(
      "Invalid",
      `fs: key must name a file, not a folder (it ends in a separator, "." or ".."): ${JSON.stringify(key)}`
    );
  }

  // The adapter stores per-object metadata in a sidecar at
  // `${bodyPath}${SIDECAR_SUFFIX}`. A key whose body path lands on another
  // key's sidecar lets a same-root caller silently rewrite that key's
  // stored contentType / etag / metadata (upload), wipe them (delete), or
  // hide bytes from `list()` (walk() filters the suffix). Reject anything
  // that resolves to a sidecar path so the namespace stays unambiguous.
  if (aliasesSidecarPath(resolved)) {
    throw new FilesError(
      "Invalid",
      `fs: keys ending in ${SIDECAR_SUFFIX}, ${RESUMABLE_SUFFIX}, or ${TEMP_SUFFIX} are reserved for adapter sidecars: ${JSON.stringify(key)}`
    );
  }

  return resolved;
};

// `realpath`, for a file that may be replaced meanwhile. On Linux, Bun opens
// the file and asks what the open file is called, so it reports `ENOENT` when an
// upload lands in between. `stat` has no such gap: it throws for a file that
// really is missing, and otherwise the file is there to be looked up again.
const realpathOf = async (target: string): Promise<string> => {
  for (let tries = 1; ; tries += 1) {
    try {
      // eslint-disable-next-line no-await-in-loop -- each try follows a failed one
      return await fsp.realpath(target);
    } catch (error) {
      if (errorCode(error) !== "ENOENT" || tries === MAX_REALPATH_TRIES) {
        throw error;
      }

      // eslint-disable-next-line no-await-in-loop -- see above
      await fsp.stat(target);
    }
  }
};

const realpathUnderRoot = async (
  root: string,
  target: string,
  key: string
): Promise<string> => {
  const [realRoot, realTarget] = await Promise.all([
    fsp.realpath(root),
    realpathOf(target),
  ]);

  const rootWithSep = realRoot.endsWith(path.sep)
    ? realRoot
    : realRoot + path.sep;

  if (realTarget !== realRoot && !realTarget.startsWith(rootWithSep)) {
    throw new FilesError(
      "Invalid",
      `fs: key resolves outside adapter root: ${JSON.stringify(key)}`
    );
  }

  return realTarget;
};

// The write-side counterpart of `realpathUnderRoot`, for a path that may not
// exist yet. `realpath` needs an existing target, so walk up to the nearest
// existing ancestor, resolve that through any symlinks, require it to be
// under `root`, and re-join the not-yet-created tail. Without this,
// `root/link -> /outside` lets `upload("link/x")` write — and `delete("link/x")`
// unlink — outside the root, which the read paths already reject. Runs before
// any `mkdir`, so the escape is caught before even a directory is created.
const writePathUnderRoot = async (
  root: string,
  target: string,
  key: string
): Promise<string> => {
  const tail: string[] = [path.basename(target)];
  let dir = path.dirname(target);

  // `resolveKeyPath` guarantees `root` is a strict ancestor, so the loop
  // terminates there; a missing root itself is created by `ensureDirFor`.
  while (dir !== root) {
    try {
      // eslint-disable-next-line no-await-in-loop -- walks up one ancestor per iteration until one exists.
      const realDir = await realpathUnderRoot(root, dir, key);

      return path.join(realDir, ...tail);
    } catch (error) {
      // `ENOTDIR` is a file further up the path (`a.txt/b/c` with `a.txt` an
      // object): keep walking, as for a missing folder, until the walk
      // reaches that file and vets it. What it means is the caller's to
      // say: nothing to remove for `delete`, a `Conflict` for a write.
      const code = errorCode(error);

      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw error;
      }
    }

    tail.unshift(path.basename(dir));
    dir = path.dirname(dir);
  }

  return target;
};

const sidecarPathOf = (bodyPath: string): string => bodyPath + SIDECAR_SUFFIX;

// `O_NOFOLLOW` where the platform has one (everywhere but Windows): the open
// itself then refuses a symlink at the final path segment with `ELOOP`.
const O_NOFOLLOW = fsConstants.O_NOFOLLOW ?? 0;

// Open a resumable upload's partial without following a symlink planted at its
// key-derived path. `writePathUnderRoot` only vets the parent directory, so a
// plain open of `root/x.fls-part -> /elsewhere` would write (and `complete()`
// would read and then rename into place) a file outside the root. The `lstat`
// covers Windows, which has no `O_NOFOLLOW`; on POSIX the flag also closes the
// window between the check and the open.
const openPartial = async (
  partPath: string,
  key: string,
  flags: number
): Promise<fsp.FileHandle> => {
  let stat: Stats | undefined;

  try {
    stat = await fsp.lstat(partPath);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") {
      throw error;
    }
  }

  if (stat && !stat.isFile()) {
    throw new FilesError(
      "Conflict",
      `fs: the resumable upload's partial for ${JSON.stringify(key)} is not a regular file (a symlink or folder sits at its staging path)`
    );
  }

  // eslint-disable-next-line no-bitwise -- POSIX open flags are a bitmask
  return await fsp.open(partPath, flags | O_NOFOLLOW);
};

// Write all of `data` at `offset`, and return how much of it went in. One write
// can stop short, which is how a disk that is filling up answers: the next write
// is the one that fails, with the reason. One that takes nothing and gives no
// reason ends the loop, and the caller sees an offset that didn't move.
const writeFully = async (
  handle: fsp.FileHandle,
  data: Uint8Array,
  offset: number
): Promise<number> => {
  let written = 0;

  while (written < data.byteLength) {
    // eslint-disable-next-line no-await-in-loop -- each write starts where the last one stopped.
    const { bytesWritten } = await handle.write(
      data,
      written,
      data.byteLength - written,
      offset + written
    );

    if (bytesWritten === 0) {
      break;
    }

    written += bytesWritten;
  }

  return written;
};

// Read a finished partial a piece at a time: a resumable upload can be larger
// than memory, and Node refuses to read more than 2 GiB in one call.
const hashPartial = async (
  partPath: string,
  key: string
): Promise<{ etag: string; size: number }> => {
  const handle = await openPartial(partPath, key, fsConstants.O_RDONLY);
  const sha1 = createHash("sha1");
  const piece = new Uint8Array(HASH_PIECE_BYTES);
  let size = 0;

  try {
    while (true) {
      // eslint-disable-next-line no-await-in-loop -- each read starts where the last one stopped.
      const { bytesRead } = await handle.read(piece, 0, piece.byteLength, size);

      if (bytesRead === 0) {
        return { etag: etagOf(sha1), size };
      }

      sha1.update(piece.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    await handle.close();
  }
};

// `stat` that only accepts a regular file. A directory (or socket, FIFO, …) at
// a key's path is not an object — `list()` never yields one — so `head`,
// `exists`, `download`, `copy`, and `move` report it as `NotFound`, like a
// prefix with no object on a cloud store, instead of describing the folder or
// failing later with a retryable `EISDIR`.
const statFile = async (target: string, key: string): Promise<Stats> => {
  const stat = await fsp.stat(target);

  if (!stat.isFile()) {
    throw new FilesError(
      "NotFound",
      `fs: no file at key (the path is a directory or other non-file): ${JSON.stringify(key)}`
    );
  }

  return stat;
};

// Whether `delete()` has anything to remove at `bodyPath`. A directory is not
// an object, and a path under a file (`ENOTDIR`) can't hold one, so both are
// the same no-op as a missing key — unless the file in the way is the adapter
// root itself, a misconfiguration that fails loudly rather than looking empty.
// `lstat`, so a symlink at the key is unlinked rather than followed; a plain
// miss still clears an orphan sidecar.
const hasDeletableBody = async (
  root: string,
  bodyPath: string
): Promise<boolean> => {
  try {
    const stat = await fsp.lstat(bodyPath);

    return !stat.isDirectory();
  } catch (error) {
    const code = errorCode(error);

    if (code === "ENOENT") {
      return true;
    }

    if (code !== "ENOTDIR") {
      throw error;
    }

    const rootStat = await fsp.stat(root);

    if (!rootStat.isDirectory()) {
      throw new FilesError(
        "Invalid",
        "fs: adapter root is not a directory",
        error
      );
    }

    return false;
  }
};

const readSidecar = async (bodyPath: string): Promise<Sidecar | undefined> => {
  try {
    const raw = await fsp.readFile(sidecarPathOf(bodyPath), "utf-8");
    // SAFETY: sidecars are only ever written by `commitStaged` from a
    // `Sidecar`; the three required fields are checked below so a foreign
    // JSON object reads as absent rather than as a half-typed record (a file
    // that isn't JSON at all surfaces as a parse error).
    const parsed = JSON.parse(raw) as Partial<Sidecar>;
    const { contentType, etag, lastModified } = parsed;

    if (isString(contentType) && isString(etag) && isNumber(lastModified)) {
      return { ...parsed, contentType, etag, lastModified };
    }

    return undefined;
  } catch (error) {
    // `EISDIR` is a folder at the sidecar path: `report.meta.json/page.txt`
    // is an ordinary key, and its folder is not `report`'s sidecar.
    const code = errorCode(error);

    if (code === "ENOENT" || code === "EISDIR") {
      return undefined;
    }

    throw mapFsError(error);
  }
};

// Names the file a body is in, so a reader can tell whether a sidecar was
// written for the body beside it. A rename keeps all three. The time is cut to
// whole milliseconds because Node and Bun round the rest differently.
const bodyIdOf = ({ ino, mtimeMs, size }: Stats): string =>
  `${ino}-${size}-${Math.trunc(mtimeMs)}`;

// Named like a staging file, so keys can't collide with it and `list()` hides
// one that a crash left behind.
const lockPathOf = (bodyPath: string): string =>
  `${bodyPath}.lock${TEMP_SUFFIX}`;

const lockStateOf = async (
  lockPath: string
): Promise<"blocked" | "free" | "held" | "stale"> => {
  try {
    const stats = await fsp.lstat(lockPath);

    // Only a key like `a.txt.lock.fls-tmp/x` puts a folder there.
    if (stats.isDirectory()) {
      return "blocked";
    }

    return Date.now() - stats.mtimeMs < LOCK_STALE_MS ? "held" : "stale";
  } catch {
    return "free";
  }
};

// Remove a lock whose process died. Others may have found it too, and by the
// time this gets to it one of them may hold a new lock at the same path. So
// only one at a time may remove it, under a lock of its own, after another look.
const removeStaleLock = async (lockPath: string): Promise<void> => {
  const unlock = await lockFile(lockPath);

  try {
    if ((await lockStateOf(lockPath)) === "stale") {
      await fsp.rm(lockPath, { force: true });
    }
  } finally {
    await unlock();
  }
};

// Take the lock that keeps other processes out of `bodyPath`'s commit, and
// return what releases it. Where a lock file can't be made (a missing folder, a
// full or read-only disk) the caller goes ahead without one: its own calls
// report what's wrong, and a `delete` has to work on a full disk.
const lockFile = async (bodyPath: string): Promise<() => Promise<void>> => {
  const lockPath = lockPathOf(bodyPath);

  while (true) {
    try {
      // eslint-disable-next-line no-await-in-loop -- one try at a time, until the holder is done
      const handle = await fsp.open(lockPath, "wx");
      const since = Date.now();
      // eslint-disable-next-line no-await-in-loop -- see above
      await handle.close();

      return async () => {
        // A lock held for longer may have been taken over since.
        if (Date.now() - since < LOCK_STALE_MS) {
          await bestEffortRm(lockPath);
        }
      };
    } catch (error) {
      if (errorCode(error) !== "EEXIST") {
        return () => Promise.resolve();
      }
    }

    // One that is free by now was let go in the meantime: try again, and leave
    // the path alone, since the next holder's lock may already be there.
    // eslint-disable-next-line no-await-in-loop -- see above
    const state = await lockStateOf(lockPath);

    // While a folder is there nobody can take this lock, so there is no holder
    // to wait for. That leaves what a folder without room for a lock file has:
    // writers in this process take turns, and only one in another process, or a
    // read between the two renames, can meet half of a commit.
    if (state === "blocked") {
      return () => Promise.resolve();
    }

    if (state === "held") {
      // Spread out, so that waiting processes don't retry in step.
      // eslint-disable-next-line no-await-in-loop -- see above
      await delay(1 + Math.random() * 4);
    } else if (state === "stale") {
      // One that can't be removed would keep this loop going forever.
      try {
        // eslint-disable-next-line no-await-in-loop -- see above
        await removeStaleLock(lockPath);
      } catch {
        return () => Promise.resolve();
      }
    }
  }
};

// Tells one pair from another. The body alone isn't enough: Linux gives a new
// file the inode number of one just deleted, and its clock ticks every few
// milliseconds, so two bodies of one size can have the same id in turn. The
// change time tells a file from itself before a move away and back.
const pairIdOf = ({
  sidecar,
  stat,
}: {
  sidecar: Sidecar | undefined;
  stat: Stats;
}): string => JSON.stringify([bodyIdOf(stat), stat.ctimeMs, sidecar]);

// Read a body and the sidecar written for it. They are two files, renamed into
// place one after the other, so a read during a commit can find one from before
// it and one from after. `look` finds the body: a file's stats, and for a
// download the open file, which `discard` closes when it has to look again.
//
// A sidecar that names another body isn't always half of a commit. One from an
// older version names none, and in a restored backup or a checkout every body
// is a new file. So the pair stands once the same two files are there on both
// sides of a moment without a lock, which a commit holds until both are in place.
// Moves can take a file away and back between those two looks, and its change
// time only shows that once the clock has ticked, so a body that was just put
// there doesn't count yet.
const readPair = async <Seen extends { stat: Stats }>(
  bodyPath: string,
  look: () => Promise<Seen>,
  discard?: (seen: Seen) => Promise<void>
): Promise<Seen & { sidecar: Sidecar | undefined }> => {
  const lockPath = lockPathOf(bodyPath);
  let settled: string | undefined;

  for (let reads = 1; ; reads += 1) {
    // Body first. No other file gets its inode number while it's open, so a
    // sidecar read after that and naming it can only be its own.
    const before = Date.now();
    // eslint-disable-next-line no-await-in-loop -- each read depends on what the last one found
    const seen = await look();
    let sidecar: Sidecar | undefined;

    try {
      // eslint-disable-next-line no-await-in-loop -- see above
      sidecar = await readSidecar(bodyPath);
    } catch (error) {
      // eslint-disable-next-line no-await-in-loop -- see above
      await discard?.(seen);
      throw error;
    }

    const pair = { ...seen, sidecar };
    const id = pairIdOf(pair);

    if (
      sidecar?.body === bodyIdOf(seen.stat) ||
      settled === id ||
      reads === MAX_PAIR_READS
    ) {
      return pair;
    }

    // eslint-disable-next-line no-await-in-loop -- see above
    await discard?.(seen);

    // A change time in the future is another machine's clock, and says nothing.
    const { ctimeMs } = seen.stat;

    const isNew =
      ctimeMs > before - CHANGE_TICK_MS &&
      ctimeMs < Date.now() + CHANGE_TICK_MS;

    // eslint-disable-next-line no-await-in-loop -- see above
    if (isNew || (await lockStateOf(lockPath)) === "held") {
      settled = undefined;
      // eslint-disable-next-line no-await-in-loop -- see above
      await delay(1);
    } else {
      settled = id;
    }
  }
};

// Plain descriptors rather than `FileHandle`s: Node throws when it finds a
// handle nobody closed, and a streamed body may never be read.
const openFd = promisify(open);
const statFd = promisify(fstat);
const readFd = promisify(readFile);
const closeFd = promisify(close);

// Closes the file behind a streamed body that was dropped without being read.
const unreadBodies = new FinalizationRegistry<number>(closeSync);

// What occupies `sidecarPath`: a folder there is not a sidecar (see
// `readSidecar`). Any failure to look reads as "none": the commit's own renames
// report what's really wrong.
const sidecarEntry = async (
  sidecarPath: string
): Promise<"file" | "folder" | "none"> => {
  try {
    const stat = await fsp.lstat(sidecarPath);

    return stat.isDirectory() ? "folder" : "file";
  } catch {
    return "none";
  }
};

// A sidecar is renamed into place after its body, so one that can never land
// (a folder is in its way) would fail the write with the new body already
// published. Refuse before anything is renamed.
const assertSidecarCanLand = async (sidecarPath: string): Promise<void> => {
  if ((await sidecarEntry(sidecarPath)) === "folder") {
    throw new FilesError(
      "Conflict",
      "fs: a folder sits where this key's sidecar belongs"
    );
  }
};

// A file sitting where the key needs a folder (`a.txt/b/c` with `a.txt` an
// object) fails the same way on every attempt, and nothing the caller named
// is missing, so it is a `Conflict`: `mkdir` reports `EEXIST` when the file is
// the direct parent, but `ENOTDIR` (which reads as `NotFound`) when it is
// further up.
const ensureDirFor = async (filePath: string): Promise<void> => {
  try {
    await fsp.mkdir(path.dirname(filePath), { recursive: true });
  } catch (error) {
    if (errorCode(error) === "ENOTDIR") {
      throw new FilesError(
        "Conflict",
        "fs: a file sits where this key needs a folder",
        error
      );
    }

    throw error;
  }
};

// Best-effort delete used in error-recovery and copy-without-source-sidecar
// paths. We deliberately swallow errors: the calling site is already in a
// failure or cleanup branch where surfacing a secondary error obscures the
// real one (or in the copy case, a missing destination sidecar is the
// desired state, so any rm error is moot).
const bestEffortRm = async (target: string): Promise<void> => {
  try {
    await fsp.rm(target, { force: true });
  } catch {
    // ignore — this is a best-effort cleanup, see comment above
  }
};

// Per-call staging path next to the final one. `randomUUID` (not
// `pid + Date.now()`) so two concurrent uploads to the same key can't share a
// staging file — with a shared name one call's rename ENOENTs and the survivor
// ends up with the other call's bytes. The final name isn't part of it: a
// filesystem allows 255 bytes, and a long name has no room for a UUID too.
const tempPathFor = (finalPath: string): string =>
  path.join(path.dirname(finalPath), `${randomUUID()}${TEMP_SUFFIX}`);

// Serializes the commit step (body rename, then sidecar rename) per body path
// so two same-key writes can't interleave their renames and leave one call's
// body beside the other's sidecar/etag. `delete()` and `move()` touch the same
// pair of files, so they take the lock too. Only the renames are held — the
// (slow) staging writes still run concurrently. The queue is for the writers in
// this process, and the lock file keeps out the ones in others.
const inCommitTurn = createKeyedQueue();

const withCommitLock = <T>(
  bodyPath: string,
  fn: () => Promise<T>
): Promise<T> =>
  inCommitTurn(bodyPath, async () => {
    const unlock = await lockFile(bodyPath);

    try {
      return await fn();
    } finally {
      await unlock();
    }
  });

const isSameFile = async (a: string, b: string): Promise<boolean> => {
  try {
    const [left, right] = await Promise.all([fsp.lstat(a), fsp.lstat(b)]);

    return left.dev === right.dev && left.ino === right.ino;
  } catch {
    return false;
  }
};

const lockOrderOf = (bodyPath: string): string =>
  resolvedKeySegments(bodyPath).join("/");

// Hold the locks of both ends of a move. Always taken in the same order, so
// two opposite moves (`a` to `b` and `b` to `a`) can't each hold the lock the
// other waits for; a move onto itself takes its one lock once, since a nested
// second turn would wait for the first forever. That goes for two spellings of
// one path too (`a.txt` and `A.txt` on macOS and Windows), which share a lock
// file, so the order goes by the folded path and only then by the spelling.
const withMoveLocks = (
  fromPath: string,
  toPath: string,
  fn: () => Promise<void>
): Promise<void> => {
  if (fromPath === toPath) {
    return withCommitLock(fromPath, fn);
  }

  const order =
    compareKeys(lockOrderOf(fromPath), lockOrderOf(toPath)) ||
    compareKeys(fromPath, toPath);

  const [first, second] = order < 0 ? [fromPath, toPath] : [toPath, fromPath];

  return withCommitLock(first, async () => {
    const isOnePath = await isSameFile(lockPathOf(first), lockPathOf(second));

    await (isOnePath ? fn() : withCommitLock(second, fn));
  });
};

// Publish a fully-staged body at `bodyPath` together with its sidecar: the
// sidecar is staged too, then both are renamed into place under the commit
// lock. `stagedBodyPath` is the caller's already-written staging file (an
// `upload()` temp or a completed resumable partial). On failure only the
// sidecar staging file is cleaned up here — the caller owns its body staging.
const commitStaged = async (
  bodyPath: string,
  stagedBodyPath: string,
  sidecar: Sidecar
): Promise<void> => {
  const sidecarPath = sidecarPathOf(bodyPath);
  await assertSidecarCanLand(sidecarPath);
  const stagedSidecarPath = tempPathFor(sidecarPath);

  try {
    const body = bodyIdOf(await fsp.stat(stagedBodyPath));
    await fsp.writeFile(
      stagedSidecarPath,
      JSON.stringify({ ...sidecar, body })
    );
    await withCommitLock(bodyPath, async () => {
      await fsp.rename(stagedBodyPath, bodyPath);
      await fsp.rename(stagedSidecarPath, sidecarPath);
    });
  } catch (error) {
    await bestEffortRm(stagedSidecarPath);
    throw error;
  }
};

// Write `bytes` to a per-call staging file then commit it (with its sidecar)
// atomically, so a crash mid-write never leaves a half-written body that
// subsequent reads would see.
const writeStagedThenCommit = async (
  bodyPath: string,
  bytes: Uint8Array,
  sidecar: Sidecar
): Promise<void> => {
  const stagedBodyPath = tempPathFor(bodyPath);

  try {
    await fsp.writeFile(stagedBodyPath, bytes);
    await commitStaged(bodyPath, stagedBodyPath, sidecar);
  } catch (error) {
    // Best-effort cleanup of the staging file on failure. `rm` with `force`
    // swallows ENOENT if rename already moved it.
    await bestEffortRm(stagedBodyPath);
    throw error;
  }
};

// Walk the folders under `root` that can hold a key starting with `prefix`,
// yielding posix-style relative keys for every non-sidecar regular file in
// them. We use `withFileTypes` to avoid an extra `stat`
// per entry, and skip sidecars at the leaf so they never surface as
// user-visible objects.
const walk = async function* walk(
  root: string,
  prefix: string
): AsyncIterable<string> {
  const stack: string[] = [root];

  for (let dir = stack.pop(); dir !== undefined; dir = stack.pop()) {
    let entries: Dirent[];

    try {
      // eslint-disable-next-line no-await-in-loop -- stack-based tree walk reads one directory per iteration.
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch (error) {
      // A missing root lists as empty; a subdirectory that vanished between
      // its parent's readdir and this one is skipped rather than ending the
      // whole walk.
      if (errorCode(error) === "ENOENT") {
        if (dir === root) {
          return;
        }

        continue;
      }

      throw error;
    }

    // oxlint-disable-next-line sonarjs/too-many-break-or-continue-in-loop -- the guard-continues (recurse dirs, skip non-files, skip sidecars) are the clearest form of this filter.
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      // Posix-style keys regardless of host OS so callers see the same key
      // shape on Windows and Unix. `path.relative` returns the platform
      // separator; replace it before yielding.
      const rel = path.relative(root, abs).split(path.sep).join("/");

      if (entry.isDirectory()) {
        if (canHoldPrefix(rel, prefix)) {
          stack.push(abs);
        }

        continue;
      }

      if (!entry.isFile()) {
        continue;
      }

      if (
        entry.name.endsWith(SIDECAR_SUFFIX) ||
        entry.name.endsWith(RESUMABLE_SUFFIX) ||
        entry.name.endsWith(TEMP_SUFFIX)
      ) {
        continue;
      }

      yield rel;
    }
  }
};

const infoFromSidecar = (
  key: string,
  sidecar: Sidecar | undefined,
  size: number,
  mtimeMs: number
): FileInfo => ({
  contentType: sidecar?.contentType ?? DEFAULT_CONTENT_TYPE,
  ...(sidecar?.etag && { etag: sidecar.etag }),
  key,
  lastModified: sidecar?.lastModified ?? mtimeMs,
  ...(sidecar?.metadata && { metadata: sidecar.metadata }),
  size,
});

export const fs = (opts: FsAdapterOptions): FsAdapter => {
  if (!opts.root) {
    throw new FilesError("Invalid", "fs adapter: missing `root` directory.");
  }

  const root = path.resolve(opts.root);
  const { urlBaseUrl } = opts;

  return defineAdapter<FsAdapter>(mapFsError, {
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      metadata: true,
      // Only a `urlBaseUrl` link is a public URL. Without one, `url(key)`
      // returns a `file://` path on this machine, which no browser or
      // gateway redirect can serve (and which leaks the server path).
      publicUrl: Boolean(urlBaseUrl),
      rangeRead: true,
      // `copy()` is a local `fs.copyFile` — no body round-trip.
      serverSideCopy: true,
      // `url()` returns a `file://` or static-server URL — never a signed,
      // time-limited one (there's no signature to bind an expiry into).
      signedUrl: { supported: false },
    },
    async copy(from, to) {
      const fromPath = resolveKeyPath(root, from);
      const toKeyPath = resolveKeyPath(root, to);

      const realFromPath = await realpathUnderRoot(root, fromPath, from);

      const lookAtSource = async () => ({
        stat: await statFile(realFromPath, from),
      });

      let source = await readPair(fromPath, lookAtSource);
      const toPath = await writePathUnderRoot(root, toKeyPath, to);
      await ensureDirFor(toPath);
      // Copy into a staging file and rename it into place, like `upload()`.
      // Writing to `toPath` directly would follow a symlink already sitting
      // at the destination (or at its sidecar path) and overwrite whatever
      // it points at — outside the root included; `rename` replaces the
      // link itself.
      const stagedBodyPath = tempPathFor(toPath);

      try {
        // A source replaced while it was being copied may have given either
        // body, so copy again until it is the same one before and after.
        for (let copies = 1; ; copies += 1) {
          // eslint-disable-next-line no-await-in-loop -- each copy is checked before the next
          await fsp.copyFile(realFromPath, stagedBodyPath);
          const copied = pairIdOf(source);
          // eslint-disable-next-line no-await-in-loop -- see above
          source = await readPair(fromPath, lookAtSource);

          if (pairIdOf(source) === copied || copies === MAX_PAIR_READS) {
            break;
          }
        }

        const { sidecar } = source;

        // If the source had a sidecar, copy it (refreshing
        // `lastModified`). If not, mirror that by removing any stale
        // destination sidecar from a prior upload at the same key —
        // synthesizing one would require re-reading the body to hash it.
        await (sidecar
          ? commitStaged(toPath, stagedBodyPath, {
              ...sidecar,
              lastModified: Date.now(),
            })
          : withCommitLock(toPath, async () => {
              await fsp.rename(stagedBodyPath, toPath);
              await bestEffortRm(sidecarPathOf(toPath));
            }));
      } catch (error) {
        await bestEffortRm(stagedBodyPath);
        throw error;
      }
    },
    async delete(key) {
      const bodyPath = await writePathUnderRoot(
        root,
        resolveKeyPath(root, key),
        key
      );

      await withCommitLock(bodyPath, async () => {
        // A directory at the key is not an object (`head` reports it as
        // `NotFound`), so deleting it is the same no-op as deleting a
        // missing key — never a recursive removal of everything under it.
        if (!(await hasDeletableBody(root, bodyPath))) {
          return;
        }

        // `force: true` makes both unlinks idempotent — matches the
        // silent-on-missing behavior of S3/Azure.
        await fsp.rm(bodyPath, { force: true });
        const sidecarPath = sidecarPathOf(bodyPath);

        if ((await sidecarEntry(sidecarPath)) !== "folder") {
          await fsp.rm(sidecarPath, { force: true });
        }
      });
    },
    async download(key, downloadOpts) {
      const bodyPath = resolveKeyPath(root, key);

      const realBodyPath = await realpathUnderRoot(root, bodyPath, key);

      // Read from the file the metadata describes: by the time the body is
      // read, an upload may have put another one at its path.
      const { fd, sidecar, stat } = await readPair(
        bodyPath,
        async () => {
          await statFile(realBodyPath, key);
          const opened = await openFd(realBodyPath, "r");

          return { fd: opened, stat: await statFd(opened) };
        },
        (seen) => closeFd(seen.fd)
      );

      const baseMeta = {
        contentType: sidecar?.contentType ?? DEFAULT_CONTENT_TYPE,
        ...(sidecar?.etag && { etag: sidecar.etag }),
        key,
        lastModified: sidecar?.lastModified ?? stat.mtimeMs,
        ...(sidecar?.metadata && { metadata: sidecar.metadata }),
      };

      const range = downloadOpts?.range;

      // Node's createReadStream takes inclusive `start`/`end` byte offsets,
      // matching ByteRange; an omitted `end` reads to EOF.
      const streamRange = range
        ? {
            start: range.start,
            ...(range.end !== undefined && { end: range.end }),
          }
        : undefined;

      if (downloadOpts?.as === "stream") {
        const factory = () => {
          unreadBodies.unregister(factory);

          return toWebStream(
            createReadStream(realBodyPath, { ...streamRange, fd })
          );
        };

        unreadBodies.register(factory, fd, factory);

        return createStoredFile(
          {
            ...baseMeta,
            size: range ? rangedSize(stat.size, range) : stat.size,
          },
          {
            factory,
            kind: "stream",
          }
        );
      }

      if (range) {
        // Read just the slice off disk rather than buffering the whole file
        // and trimming — the point of a range request is to touch less data.
        const bytes = await collectStream(
          toWebStream(createReadStream(realBodyPath, { ...streamRange, fd }))
        );

        return createStoredFile(
          { ...baseMeta, size: bytes.byteLength },
          { data: bytes, kind: "buffer" }
        );
      }

      let buf: Buffer;

      try {
        buf = await readFd(fd);
      } finally {
        await closeFd(fd);
      }

      const bytes = new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

      return createStoredFile(
        { ...baseMeta, size: bytes.byteLength },
        { data: bytes, kind: "buffer" }
      );
    },
    exists(key) {
      // File-only, like head(): a directory at the key reads as absent.
      const bodyPath = resolveKeyPath(root, key);

      return existsByProbe(
        async () => statFile(await realpathUnderRoot(root, bodyPath, key), key),
        mapFsError
      );
    },
    async head(key) {
      const bodyPath = resolveKeyPath(root, key);

      const realBodyPath = await realpathUnderRoot(root, bodyPath, key);

      const { sidecar, stat } = await readPair(bodyPath, async () => ({
        stat: await statFile(realBodyPath, key),
      }));

      return infoFromSidecar(key, sidecar, stat.size, stat.mtimeMs);
    },
    async list(options): Promise<ListResult> {
      const prefix = options?.prefix ?? "";
      const limit = options?.limit ?? 1000;
      const cursor = options?.cursor;
      const keys: string[] = [];

      for await (const key of walk(root, prefix)) {
        if (key.startsWith(prefix)) {
          keys.push(key);
        }
      }

      keys.sort(compareKeys);

      // Cursor is the last key returned in the previous page — start at
      // the first key strictly greater. Same scheme as the in-memory fake
      // adapter, so callers see consistent pagination semantics across
      // the fake (`test/fake-adapter.ts`) and fs adapters.
      const page = pageKeyList(keys, {
        ...(options?.delimiter && { delimiter: options.delimiter }),
        limit,
        ...(prefix && { prefix }),
        ...(cursor !== undefined && { cursor }),
      });

      const items: FileInfo[] = [];

      for (const key of page.keys) {
        const bodyPath = path.join(root, ...key.split("/"));

        try {
          // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- sequential read per page key; small bounded page, order preserved.
          const { sidecar, stat } = await readPair(bodyPath, async () => ({
            stat: await fsp.stat(bodyPath),
          }));

          items.push(infoFromSidecar(key, sidecar, stat.size, stat.mtimeMs));
        } catch (error) {
          // A file that vanished between walk and stat — skip rather
          // than fail the whole list. Matches how cloud listings behave
          // when an object is deleted mid-page.
          if (errorCode(error) === "ENOENT") {
            continue;
          }

          throw mapFsError(error);
        }
      }

      return {
        items,
        ...(page.cursor !== undefined && { cursor: page.cursor }),
        ...(page.prefixes && { prefixes: page.prefixes }),
      };
    },
    async move(from, to) {
      const [fromPath, toPath] = await Promise.all([
        writePathUnderRoot(root, resolveKeyPath(root, from), from),
        writePathUnderRoot(root, resolveKeyPath(root, to), to),
      ]);

      // Only a file moves: `rename` on a directory would carry the whole
      // tree under it, which no other adapter's `move(key)` does.
      await statFile(fromPath, from);
      // The destination's lock file goes in this folder. Without it the move
      // would go ahead unlocked, beside another process writing the same key.
      await ensureDirFor(toPath);

      await withMoveLocks(fromPath, toPath, async () => {
        // Look again: another write may have taken the file while this waited.
        await statFile(fromPath, from);
        const fromSidecarPath = sidecarPathOf(fromPath);
        const toSidecarPath = sidecarPathOf(toPath);

        // A folder at the source's sidecar path holds other keys: it is not
        // this key's sidecar, and stays where it is.
        const hasSidecar = (await sidecarEntry(fromSidecarPath)) === "file";

        if (hasSidecar) {
          await assertSidecarCanLand(toSidecarPath);
        }

        // Atomic per-file rename — no byte round-trip, unlike
        // copy()+delete().
        await fsp.rename(fromPath, toPath);

        // Move the sidecar alongside the body. If the source had none,
        // mirror that by clearing any stale destination sidecar from a prior
        // upload at the same key (same stance as copy()).
        await (hasSidecar
          ? fsp.rename(fromSidecarPath, toSidecarPath)
          : bestEffortRm(toSidecarPath));
      });
    },
    name: "fs",
    raw: { root },
    resumableUpload(key, resumableOpts): OffsetResumableDriver {
      const bodyPath = resolveKeyPath(root, key);
      const tempPath = bodyPath + RESUMABLE_SUFFIX;
      let contentType = DEFAULT_CONTENT_TYPE;

      return {
        adopt(session: ResumableUploadSession) {
          if (session.provider !== "fs") {
            throw new FilesError(
              "Invalid",
              `Cannot resume a ${session.provider} session on an fs adapter.`
            );
          }

          if (session.key !== key) {
            throw new FilesError(
              "Invalid",
              "Resume token does not match this upload's key."
            );
          }

          // The temp path is fully derived from the traversal-checked key, so
          // never adopt the token's copy — a persisted token is outside the
          // trust boundary, and a doctored `tempPath` would otherwise hand
          // `uploadAt`/`complete`/`discard` writes, renames, and deletes at an
          // arbitrary filesystem path. A mismatch also catches a token minted
          // against a different adapter root.
          if (session.tempPath !== tempPath) {
            throw new FilesError(
              "Invalid",
              "Resume token's temp path does not match this adapter's root."
            );
          }

          ({ contentType } = session);
        },
        async begin(meta): Promise<ResumableUploadSession> {
          ({ contentType } = meta);

          try {
            // Guard only — the partial keeps its key-derived path (it's what
            // `adopt` checks the token against); a symlinked ancestor that
            // escapes the root is rejected here before anything is created.
            await writePathUnderRoot(root, tempPath, key);
            await ensureDirFor(tempPath);
            // Start the partial file fresh so positional writes have a target.
            // Whatever sits at the path — a prior attempt's partial, or a
            // planted symlink — is unlinked (`rm` never follows a link), then
            // the file is created exclusively: `O_EXCL` refuses to open
            // through a link that reappears in between, so nothing outside the
            // root is ever truncated or written.
            await fsp.rm(tempPath, { force: true });

            const handle = await fsp.open(
              tempPath,
              // eslint-disable-next-line no-bitwise -- POSIX open flags are a bitmask
              fsConstants.O_WRONLY |
                fsConstants.O_CREAT |
                fsConstants.O_EXCL |
                O_NOFOLLOW
            );

            await handle.close();
          } catch (error) {
            throw mapFsError(error);
          }

          return { contentType, key, provider: "fs", tempPath };
        },
        async complete(): Promise<UploadResult> {
          try {
            // Never through a symlink, so a link planted after the last chunk
            // is neither hashed nor renamed into place.
            const { etag, size } = await hashPartial(tempPath, key);
            const lastModified = Date.now();

            const sidecar: Sidecar = {
              contentType,
              etag,
              lastModified,
              ...(resumableOpts.cacheControl && {
                cacheControl: resumableOpts.cacheControl,
              }),
              ...(resumableOpts.metadata && {
                metadata: resumableOpts.metadata,
              }),
            };

            // The partial is already staged next to the body, so commit it
            // like an `upload()` temp: sidecar staged, both renamed under the
            // commit lock. Same symlink guard as `begin` on the final path.
            await commitStaged(
              await writePathUnderRoot(root, bodyPath, key),
              tempPath,
              sidecar
            );

            return {
              contentType,
              etag,
              key,
              lastModified,
              size,
            };
          } catch (error) {
            throw mapFsError(error);
          }
        },
        async discard() {
          // Same guard as `begin` and `uploadAt`: an adopted token skips
          // both, and removing the partial through a folder symlinked out of
          // the root would delete a file outside it.
          try {
            await writePathUnderRoot(root, tempPath, key);
          } catch (error) {
            throw mapFsError(error);
          }

          await bestEffortRm(tempPath);
        },
        mode: "offset",
        partSize:
          isObject(resumableOpts.multipart) && resumableOpts.multipart.partSize
            ? resumableOpts.multipart.partSize
            : 8 * 1024 * 1024,
        async probe(): Promise<{ nextOffset: number }> {
          try {
            const stat = await fsp.stat(tempPath);

            return { nextOffset: stat.size };
          } catch (error) {
            if (errorCode(error) === "ENOENT") {
              return { nextOffset: 0 };
            }

            throw mapFsError(error);
          }
        },
        async uploadAt({ offset, data }): Promise<{ nextOffset: number }> {
          try {
            // Re-check on every chunk: an adopted session skips `begin`, so
            // this is the first write-side guard a resumed upload hits.
            await writePathUnderRoot(root, tempPath, key);

            // O_RDWR | O_CREAT: positional write, creating the partial if it's
            // missing (e.g. resuming after it was cleaned up) without
            // truncating an existing one — and never through a symlink.
            const handle = await openPartial(
              tempPath,
              key,
              // eslint-disable-next-line no-bitwise -- POSIX open flags are a bitmask
              fsConstants.O_RDWR | fsConstants.O_CREAT
            );

            try {
              const { size } = await handle.stat();

              // The partial lost bytes this upload already wrote (a cleanup
              // job removed it, and the open above recreated it empty).
              // Writing past its end would fill the hole with zeros, so
              // report how far it really goes instead.
              if (size < offset) {
                return { nextOffset: size };
              }

              return {
                nextOffset: offset + (await writeFully(handle, data, offset)),
              };
            } finally {
              await handle.close();
            }
          } catch (error) {
            throw mapFsError(error);
          }
        },
      };
    },
    get root() {
      return root;
    },
    signedUploadUrl(key, _signOpts): Promise<SignedUpload> {
      // Validate the key path even though we don't write — surfaces
      // traversal attempts before reporting unsupported capability.
      resolveKeyPath(root, key);

      return Promise.reject(
        new FilesError(
          "Unsupported",
          "fs: signedUploadUrl() is not supported. The fs adapter has no built-in upload server, signer, or verifier, so it cannot bind expiresIn, contentType, maxSize, or minSize into an upload capability. Upload through files.upload() or through an application route that enforces those controls server-side."
        )
      );
    },
    async upload(key, body, options) {
      const contentType = defaultContentType(body, options?.contentType);

      const bodyPath = await writePathUnderRoot(
        root,
        resolveKeyPath(root, key),
        key
      );

      await ensureDirFor(bodyPath);

      // We need both the bytes (for hashing + size) and a written file, so
      // a stream is drained into a Uint8Array first. The sole alternative —
      // pipe to disk while hashing in parallel — needs a tee, which doubles
      // memory anyway for any source that isn't back-pressured (and the
      // typical caller passes a small dev body).
      //
      // The drain runs under the caller's signal, so an abort or timeout
      // cancels the stream instead of reading it to the end.
      const bytes =
        body instanceof ReadableStream
          ? await collectStream(body, options?.signal)
          : await bodyToBytes(body);

      // No request carries the signal here, so check it before the write:
      // an upload the caller was told had been aborted must not land.
      throwIfAborted(options?.signal);
      const lastModified = Date.now();

      const sidecar: Sidecar = {
        contentType,
        etag: sha1Etag(bytes),
        lastModified,
        ...(options?.cacheControl && { cacheControl: options.cacheControl }),
        ...(options?.metadata && { metadata: options.metadata }),
      };

      await writeStagedThenCommit(bodyPath, bytes, sidecar);

      return {
        contentType,
        etag: sidecar.etag,
        key,
        lastModified,
        size: bytes.byteLength,
      } satisfies UploadResult;
    },
    url(key, urlOpts): Promise<string> {
      const bodyPath = resolveKeyPath(root, key);

      if (urlOpts?.responseContentDisposition) {
        throw dispositionUnsupported(
          "fs: `responseContentDisposition` is not supported. fs URLs are either `file://` URLs or static-server URLs, with no signature in which to bind the override."
        );
      }

      if (urlBaseUrl) {
        return Promise.resolve(joinPublicUrl(urlBaseUrl, key));
      }

      // Note: this does not check whether the file exists. file:// URLs
      // are inert (the browser/OS resolves them at fetch time), so
      // returning one for a missing key is the same behavior cloud
      // adapters give for a deleted-but-still-cached key — the URL just
      // 404s when used. Skipping the stat keeps url() cheap.
      return Promise.resolve(pathToFileURL(bodyPath).href);
    },
  });
};
