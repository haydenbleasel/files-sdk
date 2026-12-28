import { createReadStream, statSync } from "node:fs";
import { access, constants, mkdir, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import type { ByteRange, FileInfo, StoredFile } from "../index.js";
import { FilesError } from "../internal/errors.js";
import { isString } from "../internal/is.js";
import { isJsonObject } from "../internal/json.js";
import type { JsonObject, JsonValue } from "../internal/json.js";
import { resolvedKeySegments } from "../internal/key-prefix.js";
import { toNodeReadable, toWebStream } from "../internal/node-stream";
import { PROVIDER_OPTION_KEYS } from "./loader.js";
import type { GlobalCliOptions } from "./loader.js";
import { writeFile } from "./write-file.js";

export interface OutputOpts {
  json: boolean;
  pretty: boolean;
  verbose: boolean;
}

/** The JSON shape a {@link FilesError} serializes to on the CLI/MCP boundary. */
export interface FilesErrorJson {
  aborted: boolean;
  code: FilesError["code"];
  message: string;
  timedOut: boolean;
}

/**
 * `JSON.stringify` replacer that makes a {@link FilesError} serialize
 * usefully. A bare stringify drops `message` (a non-enumerable `Error`
 * property) while leaking the enumerable `cause` — the raw provider error,
 * which can carry request ids and headers the docs on {@link FilesError}
 * explicitly warn against shipping across a trust boundary. Bulk partial
 * failures embed live `FilesError`s in their `errors` arrays, so every
 * outward serialization goes through this. Every other value passes through
 * untouched, whatever its type.
 */
export const filesErrorReplacer = <T>(
  _key: string,
  value: T
): T | FilesErrorJson =>
  value instanceof FilesError
    ? {
        aborted: value.aborted,
        code: value.code,
        message: value.message,
        timedOut: value.timedOut,
      }
    : value;

/** Stringify for output, with {@link filesErrorReplacer} applied. */
export const toJson = <T>(data: T, pretty: boolean): string =>
  pretty
    ? JSON.stringify(data, filesErrorReplacer, 2)
    : JSON.stringify(data, filesErrorReplacer);

const humanize = <T>(data: T): string => {
  if (isString(data)) {
    return data;
  }

  return toJson(data, true);
};

export const exitCode = (code: string): number => {
  switch (code) {
    case "NotFound": {
      return 1;
    }

    case "Unauthorized": {
      return 3;
    }

    case "Conflict": {
      return 4;
    }

    // The backend failed: distinct from a usage error, so a script can retry
    // this one and fix the command for the others.
    case "Provider": {
      return 5;
    }

    // `Invalid`, `Unsupported`, `ReadOnly`, and CLI usage errors.
    default: {
      return 2;
    }
  }
};

/** Print a command result to stdout in the user's chosen format. */
export const emit = <T>(data: T, out: OutputOpts): void => {
  if (out.json) {
    process.stdout.write(`${toJson(data, out.pretty)}\n`);

    return;
  }

  process.stdout.write(`${humanize(data)}\n`);
};

/** The `error` envelope written to stderr in JSON mode. */
interface ErrorEnvelope {
  code: string;
  message: string;
  stack?: string;
}

interface ErrorPayload {
  error: ErrorEnvelope;
}

// A local file problem (a missing `--file`, an `--out` into a directory that
// doesn't exist) arrives as a Node system error naming the path. The command
// is wrong, not the backend, so it must not exit with the retryable Provider
// code. Reading a directory as a file (`events parse <dir>`) is the one local
// failure with no path: Node raises `EISDIR` from the read, after the open.
const isLocalPathError = (cause: unknown): boolean =>
  cause instanceof Error &&
  "code" in cause &&
  isString(cause.code) &&
  (cause.code === "EISDIR" || ("path" in cause && isString(cause.path)));

const errorCode = (cause: unknown): FilesError["code"] => {
  if (cause instanceof FilesError) {
    return cause.code;
  }

  return isLocalPathError(cause) ? "Invalid" : "Provider";
};

/**
 * `cause` as a {@link FilesError}, with the code {@link fail} would report —
 * for a failure that joins a bulk result's `errors` instead of ending the
 * command.
 */
export const toFilesError = (cause: unknown): FilesError =>
  FilesError.wrap(cause, errorCode(cause));

export const fail = (cause: unknown, out: OutputOpts): never => {
  const code = errorCode(cause);
  const message = cause instanceof Error ? cause.message : String(cause);
  const error: ErrorEnvelope = { code, message };

  if (out.verbose && cause instanceof Error && cause.stack) {
    error.stack = cause.stack;
  }

  const payload: ErrorPayload = { error };

  if (out.json) {
    process.stderr.write(`${JSON.stringify(payload)}\n`);
  } else {
    process.stderr.write(`error (${code}): ${message}\n`);

    if (out.verbose && cause instanceof Error && cause.stack) {
      process.stderr.write(`${cause.stack}\n`);
    }
  }

  process.exit(exitCode(code));
};

export interface BodySource {
  file?: string;
  stdin?: boolean;
}

export interface ResolvedBody {
  body: ReadableStream<Uint8Array>;
  /** Where the bytes came from, for messages: the file path or `<stdin>`. */
  hint: string;
  /** Byte length when known (a file); `-1` for stdin. */
  size: number;
}

/**
 * Resolve a body source from CLI flags as a web ReadableStream — the adapter
 * decides whether to buffer or stream. Both stdin and file paths are
 * streamed; size is unknown for stdin and reported as `-1`.
 */
export const readBody = async (source: BodySource): Promise<ResolvedBody> => {
  if (source.stdin) {
    return {
      body: toWebStream(process.stdin),
      hint: "<stdin>",
      size: -1,
    };
  }

  if (!source.file) {
    throw new FilesError("Invalid", "expected --file <path> or --stdin");
  }

  const stats = await stat(source.file);

  // Check the source before the upload starts reading it. A read error from
  // inside the adapter's upload takes whatever code its error mapper gives it
  // (Conflict or Unauthorized on fs, a retryable Provider elsewhere), when the
  // command is what's wrong.
  if (stats.isDirectory()) {
    throw new FilesError(
      "Invalid",
      `--file is a directory: ${source.file} (use --dir to upload a directory)`
    );
  }

  await access(source.file, constants.R_OK);

  return {
    body: toWebStream(createReadStream(source.file)),
    hint: source.file,
    size: stats.size,
  };
};

/**
 * Write a downloaded body to a destination file or stdout. When piping to
 * stdout, no JSON envelope is emitted on stdout — agents calling
 * `download --stdout` want the bytes, not a wrapper.
 */
export const writeBody = async (
  file: StoredFile,
  dest: { out?: string; stdout?: boolean }
): Promise<void> => {
  if (dest.stdout) {
    await pipeline(toNodeReadable(file.stream()), process.stdout);

    return;
  }

  if (!dest.out) {
    throw new FilesError("Invalid", "expected --out <path> or --stdout");
  }

  await writeFile(file, dest.out);
};

/**
 * A web `ReadableStream` over a local file that opens the descriptor lazily —
 * only on the first read, never at construction. The bulk-upload path builds
 * one of these per file and hands them all to `files.upload(items)`; deferring
 * the open (via a zero high-water-mark, so nothing is pre-buffered) keeps the
 * number of simultaneously-open descriptors bounded by the SDK's upload
 * concurrency rather than by the file count — a directory of thousands of
 * files won't exhaust the process's fd limit.
 */
export const fileBodyStream = (absPath: string): ReadableStream<Uint8Array> => {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;

  return new ReadableStream<Uint8Array>(
    {
      async cancel(reason) {
        await reader?.cancel(reason);
      },
      async pull(controller) {
        if (!reader) {
          reader = toWebStream(createReadStream(absPath)).getReader();
        }

        const { done, value } = await reader.read();

        if (done) {
          controller.close();

          return;
        }

        controller.enqueue(value);
      },
    },
    new CountQueuingStrategy({ highWaterMark: 0 })
  );
};

export interface WalkedFile {
  absPath: string;
  /** Path relative to the walk root, always with `/` separators (an object key). */
  key: string;
}

/**
 * Recursively list every regular file under `root`, returning each file's
 * absolute path and its `/`-separated key relative to `root`. Directories are
 * descended; symlinks and other special entries are skipped. The result is
 * sorted by key so a directory upload produces deterministic output.
 */
export const walkDir = async (root: string): Promise<WalkedFile[]> => {
  const out: WalkedFile[] = [];

  const walk = async (dir: string, prefix: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });

    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      const key = prefix ? `${prefix}/${entry.name}` : entry.name;

      if (entry.isDirectory()) {
        // eslint-disable-next-line no-await-in-loop -- recursive directory descent accumulating into a shared list.
        await walk(abs, key);
      } else if (entry.isFile()) {
        out.push({ absPath: abs, key });
      }
    }
  };

  await walk(root, "");
  out.sort((a, b) => (a.key < b.key ? -1 : 1));

  return out;
};

/**
 * Release a downloaded body that won't be written, so its connection doesn't
 * hold the process open. Best effort: a body already read (or part-read) is
 * released by whoever read it.
 */
export const discardBody = async (file: StoredFile): Promise<void> => {
  try {
    await file.stream().cancel();
  } catch {
    // Nothing left to release.
  }
};

/**
 * The local path a key implies under `dir` (`dir/<key>`). Refuses keys that
 * would escape `dir` (`../`, absolute) so a hostile or malformed key can't
 * write outside the chosen output directory.
 */
const pathInDir = (key: string, dir: string): string => {
  const root = path.resolve(dir);
  const dest = path.resolve(root, key);
  // A filesystem root (`/`, `C:\`) resolves with its separator already on the
  // end; appending another would refuse every key.
  const base = root.endsWith(path.sep) ? root : root + path.sep;

  if (dest !== root && !dest.startsWith(base)) {
    throw new FilesError(
      "Invalid",
      `refusing to write key outside --out-dir: ${key}`
    );
  }

  return dest;
};

/**
 * Write a downloaded {@link StoredFile} into `dir`, at the path its key
 * implies, creating intermediate directories. A folder marker (an empty object
 * whose key ends in `/`) becomes a directory. Returns the path written.
 */
export const writeBodyToDir = async (
  file: StoredFile,
  dir: string
): Promise<string> => {
  const dest = pathInDir(file.key, dir);

  // `path.resolve` dropped the slash, so a marker written as a file would take
  // the name its folder needs.
  if (file.key.endsWith("/")) {
    if (file.size > 0) {
      throw new FilesError(
        "Invalid",
        `refusing to write a key that ends in "/" but has a body: ${file.key}`
      );
    }

    await mkdir(dest, { recursive: true });
    await discardBody(file);

    return dest;
  }

  await mkdir(path.dirname(dest), { recursive: true });
  await writeFile(file, dest);

  return dest;
};

/** A key written to disk, and where. */
export interface WrittenKey {
  key: string;
  path: string;
}

const isSameFile = (a: string, b: string): boolean => {
  const options = { bigint: true, throwIfNoEntry: false } as const;
  const left = statSync(a, options);
  const right = statSync(b, options);

  return (
    left !== undefined && left.dev === right?.dev && left.ino === right.ino
  );
};

const writeUnlessTaken = async (
  load: () => Promise<StoredFile>,
  dir: string,
  earlier: readonly Promise<WrittenKey>[]
): Promise<WrittenKey> => {
  // Only the disk knows whether two spellings are one file, and only once the
  // first of them is there.
  const outcomes = await Promise.allSettled(earlier);
  const file = await load();

  try {
    for (const outcome of outcomes) {
      if (
        outcome.status === "fulfilled" &&
        outcome.value.key !== file.key &&
        // Two folders can share a directory.
        !file.key.endsWith("/") &&
        isSameFile(outcome.value.path, pathInDir(file.key, dir))
      ) {
        throw new FilesError(
          "Invalid",
          `refusing to overwrite ${outcome.value.path}: "${file.key}" and "${outcome.value.key}" are the same file there`
        );
      }
    }

    return { key: file.key, path: await writeBodyToDir(file, dir) };
  } catch (error) {
    await discardBody(file);
    throw error;
  }
};

/**
 * {@link writeBodyToDir} for a download of many keys, which can run at the same
 * time. Different keys can name one local file: `a//b` and `a/b` always do,
 * `A.txt` and `a.txt` do on a disk that ignores case. The first one asked for
 * keeps it and the rest are refused.
 */
export const createDirWriter = (
  dir: string
): ((key: string, load: () => Promise<StoredFile>) => Promise<WrittenKey>) => {
  const writes = new Map<string, Promise<WrittenKey>[]>();

  return (key, load) => {
    const name = resolvedKeySegments(key).join("/");
    const earlier = writes.get(name) ?? [];
    const written = writeUnlessTaken(load, dir, earlier);
    writes.set(name, [...earlier, written]);

    return written;
  };
};

export const parseKeyValuePairs = (
  pairs?: readonly string[]
): Record<string, string> | undefined => {
  if (!pairs || pairs.length === 0) {
    return undefined;
  }

  const out: Record<string, string> = {};

  for (const p of pairs) {
    const idx = p.indexOf("=");

    if (idx === -1) {
      throw new FilesError(
        "Invalid",
        `--metadata expects key=value, got: ${p}`
      );
    }

    out[p.slice(0, idx)] = p.slice(idx + 1);
  }

  return out;
};

/**
 * Parse a `--range` flag into a {@link ByteRange}. Mirrors the HTTP `Range`
 * header's `start-end` form (both bounds 0-based and inclusive):
 *
 * - `"0-99"` → `{ start: 0, end: 99 }` (first 100 bytes)
 * - `"100-"` → `{ start: 100 }` (byte 100 to EOF)
 *
 * Only the numeric `start-end` / `start-` shapes are accepted — suffix ranges
 * (`-500`) have no {@link ByteRange} representation. The SDK does the final
 * `start`/`end` validation, so this just rejects unparseable input loudly.
 */
export const parseRange = (raw?: string): ByteRange | undefined => {
  if (!raw) {
    return undefined;
  }

  const match = /^(?<start>\d+)-(?<end>\d*)$/u.exec(raw);

  if (!match) {
    throw new FilesError(
      "Invalid",
      `--range expects start-end or start- (bytes, 0-based, inclusive), got: ${raw}`
    );
  }

  const start = Number(match[1]);
  const end = match[2] === "" ? undefined : Number(match[2]);

  return end === undefined ? { start } : { end, start };
};

/**
 * Decode a JSON-valued flag. Returns the raw decoded value — callers narrow it
 * (`isJsonObject`) to the shape their flag expects — or `undefined` when the
 * flag was not passed.
 */
export const parseJson = (
  raw?: string,
  flag = "--config-json"
): JsonValue | undefined => {
  if (!raw) {
    return undefined;
  }

  try {
    const decoded: JsonValue = JSON.parse(raw);

    return decoded;
  } catch (error) {
    // Name the flag the user actually passed — this also parses transfer/
    // sync `--to`, and blaming --config-json there sends them debugging the
    // wrong flag. The engine's message can quote the text around the mistake,
    // and these flags carry credentials, so keep only the position from it.
    const [position = ""] = / at position \d+/u.exec(String(error)) ?? [];
    throw new FilesError("Invalid", `invalid JSON in ${flag}${position}`);
  }
};

/**
 * Decode a flag that must carry a JSON *object* (`--config-json`, `--to`).
 * `undefined` when the flag was not passed; a `FilesError` naming the flag
 * for malformed JSON or a non-object value.
 */
export const parseJsonObject = (
  raw: string | undefined,
  flag: string
): JsonObject | undefined => {
  const decoded = parseJson(raw, flag);

  if (decoded === undefined) {
    return undefined;
  }

  if (!isJsonObject(decoded)) {
    throw new FilesError("Invalid", `${flag} must be a JSON object`);
  }

  return decoded;
};

/**
 * Decode a flag carrying a whole provider configuration as JSON (`--to` on
 * transfer/sync/mcp) — the same flat shape as the global flags. `keyPrefix`,
 * the `--key-prefix` flag's own name, is accepted for `prefix`. An unknown key
 * is `Invalid`: dropping one can widen what the command touches (a lost prefix
 * would let `sync --prune` delete across the whole bucket).
 */
export const parseProviderOptions = (
  raw: string,
  flag: string
): GlobalCliOptions => {
  const decoded = parseJsonObject(raw, flag);

  if (decoded === undefined) {
    throw new FilesError("Invalid", `${flag} must be a JSON object`);
  }

  const { keyPrefix, ...options } = decoded;

  const unknown = Object.keys(options).filter(
    (key) => !Object.hasOwn(PROVIDER_OPTION_KEYS, key)
  );

  if (unknown.length > 0) {
    const names = unknown.map((key) => JSON.stringify(key)).join(", ");

    throw new FilesError(
      "Invalid",
      `${flag}: unknown option ${names} — use the global flags' names in camelCase (keyPrefix, accessKeyId, …), and put any other adapter option under "configJson"`
    );
  }

  if (keyPrefix !== undefined) {
    if (options.prefix !== undefined && options.prefix !== keyPrefix) {
      throw new FilesError(
        "Invalid",
        `${flag}: "prefix" and "keyPrefix" name the same option but have different values — pass one`
      );
    }

    options.prefix = keyPrefix;
  }

  // SAFETY: the operator's JSON is trusted to mirror the global flags — the
  // same trust the flags themselves get. Its keys were checked above;
  // `loadFiles` rejects an unknown `provider` and each adapter validates its
  // own options at construction, so a mis-shaped field surfaces as a FilesError rather than passing silently.
  return options as GlobalCliOptions;
};

/**
 * The JSON projection of a {@link FileInfo} — what `head`, `list`, `search`
 * and `download` print. Built field by field, so a downloaded
 * {@link StoredFile}'s body accessors and `name`/`type` aliases never leak in.
 */
export interface FileInfoJson {
  contentType: string;
  etag?: string;
  key: string;
  lastModified?: number;
  metadata?: Record<string, string>;
  size: number;
}

export const fileInfoToJson = (f: FileInfo): FileInfoJson => ({
  contentType: f.contentType,
  etag: f.etag,
  key: f.key,
  lastModified: f.lastModified,
  metadata: f.metadata,
  size: f.size,
});
