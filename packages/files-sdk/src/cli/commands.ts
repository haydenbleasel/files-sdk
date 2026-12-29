import { readFile } from "node:fs/promises";
import { text as readText } from "node:stream/consumers";

import type { EventFormat } from "../events/index.js";
import { events } from "../events/index.js";
import type {
  BulkOptions,
  CopyCondition,
  MultipartOptions,
  SearchMatch,
  UploadCondition,
  UploadManyItem,
} from "../index.js";
import { createFiles, sync, transfer } from "../index.js";
import { mapMany } from "../internal/core.js";
import { FilesError } from "../internal/errors.js";
import { inferTypeFromName } from "../internal/mime.js";
import { memory } from "../memory/index.js";
import {
  createDirWriter,
  emit,
  exitCode,
  fileBodyStream,
  fileInfoToJson,
  parseKeyValuePairs,
  parseProviderOptions,
  parseRange,
  readBody,
  toFilesError,
  walkDir,
  writeBody,
} from "./io.js";
import type { OutputOpts } from "./io.js";
import { describeProvider, loadFiles } from "./loader.js";
import type { GlobalCliOptions } from "./loader.js";

/**
 * Resolve the `--multipart` / `--part-size` / `--multipart-concurrency` flags
 * into the SDK's `boolean | MultipartOptions` shape. Any tuning flag implies
 * multipart even without the bare `--multipart`; absent everything, returns
 * `undefined` so the adapter's default single-PUT path stands.
 */
const buildMultipart = (opts: {
  multipart?: boolean;
  partSize?: number;
  multipartConcurrency?: number;
}): boolean | MultipartOptions | undefined => {
  const tuning: MultipartOptions = {};

  if (opts.partSize !== undefined) {
    tuning.partSize = opts.partSize;
  }

  if (opts.multipartConcurrency !== undefined) {
    tuning.concurrency = opts.multipartConcurrency;
  }

  if (Object.keys(tuning).length > 0) {
    return tuning;
  }

  return opts.multipart ? true : undefined;
};

/** The bulk-fanout knobs (`--concurrency` / `--stop-on-error`) as `BulkOptions`. */
const buildBulkOptions = (opts: {
  concurrency?: number;
  stopOnError?: boolean;
}): BulkOptions | undefined => {
  const bulk: BulkOptions = {};

  if (opts.concurrency !== undefined) {
    bulk.concurrency = opts.concurrency;
  }

  if (opts.stopOnError) {
    bulk.stopOnError = true;
  }

  return Object.keys(bulk).length > 0 ? bulk : undefined;
};

export interface CommonRunOpts extends OutputOpts {
  dryRun: boolean;
  global: GlobalCliOptions;
}

/**
 * The keys of a `<keys...>` positional: commander rejects the invocation
 * before the action runs unless at least one was given.
 */
export type KeyList = [string, ...string[]];

/** Echo what a command *would* do, merging its `detail` fields into the envelope. */
const dryRun = <Detail extends object>(
  action: string,
  detail: Detail,
  opts: CommonRunOpts
): void => {
  emit(
    {
      action,
      dryRun: true,
      provider: describeProvider(opts.global),
      ...detail,
    },
    opts
  );
};

export interface UploadCmdOpts extends CommonRunOpts {
  key?: string;
  file?: string;
  stdin?: boolean;
  dir?: string;
  contentType?: string;
  cacheControl?: string;
  metadata?: readonly string[];
  multipart?: boolean;
  partSize?: number;
  multipartConcurrency?: number;
  concurrency?: number;
  stopOnError?: boolean;
  ifMatch?: string;
  ifNoneMatch?: boolean;
}

/**
 * `--if-none-match` (create only) / `--if-match <etag>` (replace exactly that
 * generation) as the SDK's upload `condition`. Mutually exclusive.
 */
const buildUploadCondition = (opts: {
  ifMatch?: string;
  ifNoneMatch?: boolean;
}): UploadCondition | undefined => {
  if (opts.ifNoneMatch && opts.ifMatch !== undefined) {
    throw new FilesError(
      "Invalid",
      "--if-match and --if-none-match are mutually exclusive"
    );
  }

  if (opts.ifNoneMatch) {
    return { type: "create" };
  }

  return opts.ifMatch === undefined
    ? undefined
    : { etag: opts.ifMatch, type: "replace" };
};

/**
 * `--if-match <etag>` (source) plus exactly one of `--if-none-match` (create
 * the destination) / `--dest-if-match <etag>` (replace that destination
 * generation) as the SDK's copy `condition`. A conditional copy needs both
 * halves, so a partial set of flags is an error rather than a weaker request.
 */
const buildCopyCondition = (opts: {
  destIfMatch?: string;
  ifMatch?: string;
  ifNoneMatch?: boolean;
}): CopyCondition | undefined => {
  const { destIfMatch, ifMatch } = opts;
  const hasCreate = opts.ifNoneMatch === true;
  const hasReplace = destIfMatch !== undefined;

  if (!(ifMatch !== undefined || hasCreate || hasReplace)) {
    return;
  }

  if (hasCreate && hasReplace) {
    throw new FilesError(
      "Invalid",
      "--if-none-match and --dest-if-match are mutually exclusive"
    );
  }

  if (ifMatch === undefined || !(hasCreate || hasReplace)) {
    throw new FilesError(
      "Invalid",
      "a conditional copy needs --if-match <source etag> and either --if-none-match or --dest-if-match <etag>"
    );
  }

  // Past the two guards exactly one of create/replace is set, so an absent
  // --dest-if-match means --if-none-match (create).
  return {
    destination:
      destIfMatch === undefined
        ? { type: "create" }
        : { etag: destIfMatch, type: "replace" },
    source: { etag: ifMatch },
  };
};

const SINGLE_KEY_CONDITION = (flag: string, verb: string): FilesError =>
  new FilesError(
    "Invalid",
    `${flag} applies to a single key; conditional ${verb} has no bulk form`
  );

const runUploadDir = async (
  opts: UploadCmdOpts,
  dir: string,
  multipart: boolean | MultipartOptions | undefined
): Promise<void> => {
  if (opts.ifMatch !== undefined || opts.ifNoneMatch) {
    throw SINGLE_KEY_CONDITION("--if-match / --if-none-match", "upload");
  }

  const metadata = parseKeyValuePairs(opts.metadata);

  if (opts.dryRun) {
    // Local-only preview — don't walk the tree, matching the single-upload
    // dry-run which doesn't stat its --file either.
    return dryRun(
      "upload",
      {
        cacheControl: opts.cacheControl,
        contentType: opts.contentType,
        dir,
        metadata,
        multipart,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);
  const walked = await walkDir(dir);

  // Content type is inferred per-file from the key's extension unless the
  // caller pins one for the whole batch. The body is a lazily-opened stream
  // so the open-fd count stays bounded by upload concurrency, not file count.
  const items: UploadManyItem[] = walked.map((f) => ({
    body: fileBodyStream(f.absPath),
    contentType: opts.contentType ?? inferTypeFromName(f.key),
    key: f.key,
    ...(opts.cacheControl !== undefined && { cacheControl: opts.cacheControl }),
    ...(metadata !== undefined && { metadata }),
    ...(multipart !== undefined && { multipart }),
  }));

  const result = await files.upload(items, buildBulkOptions(opts));
  emit(
    {
      results: result.results,
      ...(result.errors && { errors: result.errors }),
    },
    opts
  );

  if (result.errors?.length) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};

export const runUpload = async (opts: UploadCmdOpts): Promise<void> => {
  const multipart = buildMultipart(opts);
  const condition = buildUploadCondition(opts);

  // --dir uploads a whole local tree via the SDK's bulk array form. It's
  // mutually exclusive with the single-object inputs (a key, --file, --stdin).
  if (opts.dir !== undefined) {
    if (opts.key !== undefined || opts.file !== undefined || opts.stdin) {
      throw new FilesError(
        "Invalid",
        "--dir cannot be combined with a <key>, --file, or --stdin"
      );
    }

    return runUploadDir(opts, opts.dir, multipart);
  }

  if (opts.key === undefined) {
    throw new FilesError(
      "Invalid",
      "expected a <key> (or --dir to upload a directory)"
    );
  }

  if (!opts.file && !opts.stdin) {
    throw new FilesError("Invalid", "expected --file <path> or --stdin");
  }

  const { key } = opts;
  // The body is always a stream here, which adapters store as
  // application/octet-stream when no type is given. Infer from the key's
  // extension (as --dir does per file) unless --content-type pins one.
  const contentType = opts.contentType ?? inferTypeFromName(key);

  if (opts.dryRun) {
    return dryRun(
      "upload",
      {
        cacheControl: opts.cacheControl,
        condition,
        contentType,
        key,
        metadata: parseKeyValuePairs(opts.metadata),
        multipart,
        source: opts.stdin ? "<stdin>" : opts.file,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);

  const { body: streamed } = await readBody({
    file: opts.file,
    stdin: opts.stdin,
  });

  // A conditional PutObject needs its Content-Length up front and has no
  // multipart fallback, so the adapters reject stream bodies; the CLI always
  // reads a stream, so buffer it when a predicate is set. Unconditional
  // uploads keep streaming.
  const body =
    condition === undefined
      ? streamed
      : new Uint8Array(await new Response(streamed).arrayBuffer());

  const result = await files.upload(key, body, {
    cacheControl: opts.cacheControl,
    contentType,
    metadata: parseKeyValuePairs(opts.metadata),
    ...(multipart !== undefined && { multipart }),
    ...(condition !== undefined && { condition }),
  });

  emit(result, opts);
};

export interface DownloadCmdOpts extends CommonRunOpts {
  keys: KeyList;
  out?: string;
  stdout?: boolean;
  outDir?: string;
  range?: string;
  concurrency?: number;
  stopOnError?: boolean;
  ifMatch?: string;
}

/** The `--out-dir` of a many-key download, once its flags make sense. */
const resolveOutDir = (
  opts: DownloadCmdOpts,
  range: ReturnType<typeof parseRange>
): string => {
  // --out and --stdout name a single destination; the per-object byte range
  // has no meaning across many keys. Both are single-key only.
  if (opts.out !== undefined || opts.stdout) {
    throw new FilesError(
      "Invalid",
      "--out / --stdout download a single key; use --out-dir for many"
    );
  }

  if (range !== undefined) {
    throw new FilesError(
      "Invalid",
      "--range is only supported when downloading a single key"
    );
  }

  if (opts.outDir === undefined) {
    throw new FilesError(
      "Invalid",
      "expected --out-dir <dir> when downloading multiple keys"
    );
  }

  return opts.outDir;
};

const runDownloadMany = async (
  opts: DownloadCmdOpts,
  outDir: string
): Promise<void> => {
  const { files } = await loadFiles(opts.global);

  const write = createDirWriter(outDir);

  // One download per key, not one bulk call. That resolves only once every
  // body is open, and each holds a connection until it's read, so with more
  // keys than connections it never would.
  const { errors, results } = await mapMany(
    opts.keys,
    (key) => key,
    (key) => write(key, () => files.download(key, { as: "stream" })),
    buildBulkOptions(opts),
    toFilesError
  );

  emit(
    {
      results,
      ...(errors.length > 0 && { errors }),
    },
    opts
  );

  if (errors.length > 0) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(errors[0]?.error.code ?? "Provider");
  }
};

export const runDownload = async (opts: DownloadCmdOpts): Promise<void> => {
  const range = parseRange(opts.range);

  const condition =
    opts.ifMatch === undefined ? undefined : { etag: opts.ifMatch };

  // Many keys (or an explicit --out-dir) take the bulk path: each body is
  // written under the directory at the path its key implies.
  const many = opts.keys.length > 1 || opts.outDir !== undefined;

  if (many && condition !== undefined) {
    throw SINGLE_KEY_CONDITION("--if-match", "download");
  }

  const outDir = many ? resolveOutDir(opts, range) : undefined;

  if (!many && !opts.out && !opts.stdout) {
    throw new FilesError("Invalid", "expected --out <path> or --stdout");
  }

  if (opts.dryRun) {
    if (outDir !== undefined) {
      return dryRun("download", { keys: opts.keys, outDir, range }, opts);
    }

    return dryRun(
      "download",
      {
        condition,
        dest: opts.stdout ? "<stdout>" : opts.out,
        key: opts.keys[0],
        range,
      },
      opts
    );
  }

  if (outDir !== undefined) {
    return runDownloadMany(opts, outDir);
  }

  const [key] = opts.keys;
  const { files } = await loadFiles(opts.global);

  const file = await files.download(key, {
    as: "stream",
    range,
    ...(condition !== undefined && { condition }),
  });

  await writeBody(file, { out: opts.out, stdout: opts.stdout });

  if (!opts.stdout) {
    // body went to a file; emit status to stdout in the user's chosen format
    emit(fileInfoToJson(file), opts);
  } else if (opts.verbose) {
    // body went to stdout; metadata goes to stderr so it doesn't pollute
    // the byte stream. Both modes print the JSON envelope: JSON mode honors
    // --pretty as it would on stdout, and --no-json always pretty-prints it
    // (as emit() does for humans).
    const meta = fileInfoToJson(file);

    if (opts.json) {
      const text = opts.pretty
        ? JSON.stringify(meta, null, 2)
        : JSON.stringify(meta);

      process.stderr.write(`${text}\n`);
    } else {
      process.stderr.write(`${JSON.stringify(meta, null, 2)}\n`);
    }
  }
};

export interface HeadCmdOpts extends CommonRunOpts {
  keys: KeyList;
  concurrency?: number;
  stopOnError?: boolean;
}

export const runHead = async (opts: HeadCmdOpts): Promise<void> => {
  if (opts.dryRun) {
    return dryRun("head", { keys: opts.keys }, opts);
  }

  const { files } = await loadFiles(opts.global);

  // One key keeps the original throw-on-failure contract and output shape.
  if (opts.keys.length === 1) {
    const file = await files.head(opts.keys[0]);
    emit(fileInfoToJson(file), opts);

    return;
  }

  // Many keys return a structured result instead of throwing on partial
  // failure. Surface that failure to scripts via a non-zero exit code,
  // mapped from the first error like the single-key path does.
  const result = await files.head(opts.keys, buildBulkOptions(opts));
  emit(
    {
      results: result.results.map(fileInfoToJson),
      ...(result.errors && { errors: result.errors }),
    },
    opts
  );

  if (result.errors?.length) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};

export interface ExistsCmdOpts extends CommonRunOpts {
  keys: KeyList;
  concurrency?: number;
  stopOnError?: boolean;
}

export const runExists = async (opts: ExistsCmdOpts): Promise<void> => {
  if (opts.dryRun) {
    return dryRun("exists", { keys: opts.keys }, opts);
  }

  const { files } = await loadFiles(opts.global);

  // One key keeps the original { exists, key } shape and `test -e` exit code.
  if (opts.keys.length === 1) {
    const [key] = opts.keys;
    const exists = await files.exists(key);
    emit({ exists, key }, opts);

    if (!exists) {
      // exit 1 = missing, matches `test -e` convention. Set the code rather
      // than exiting so stdout drains first.
      process.exitCode = 1;
    }

    return;
  }

  // Many keys: a structured existing/missing split. A hard error (auth,
  // transport) exits with its mapped code; otherwise any missing key exits 1,
  // scaling the single-key `test -e` convention to "all keys must exist".
  const result = await files.exists(opts.keys, buildBulkOptions(opts));
  emit(result, opts);

  // Set the exit code rather than exiting: process.exit() right after a
  // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
  // are asynchronous). The process ends once stdout drains.
  if (result.missing.length) {
    process.exitCode = 1;
  }

  // A hard error outranks "missing": an auth or transport failure must not
  // be reported as exit 1 just because another key happened to be absent.
  if (result.errors?.length) {
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};

export interface DeleteCmdOpts extends CommonRunOpts {
  keys: KeyList;
  concurrency?: number;
  stopOnError?: boolean;
  ifMatch?: string;
}

export const runDelete = async (opts: DeleteCmdOpts): Promise<void> => {
  const condition =
    opts.ifMatch === undefined ? undefined : { etag: opts.ifMatch };

  if (condition !== undefined && opts.keys.length !== 1) {
    throw SINGLE_KEY_CONDITION("--if-match", "delete");
  }

  if (opts.dryRun) {
    return dryRun("delete", { condition, keys: opts.keys }, opts);
  }

  const { files } = await loadFiles(opts.global);

  // One key keeps the original throw-on-failure contract and output shape.
  if (opts.keys.length === 1) {
    const [key] = opts.keys;
    await files.delete(key, condition ? { condition } : undefined);
    emit({ deleted: true, key }, opts);

    return;
  }

  // Many keys return a structured result instead of throwing on partial
  // failure. Surface that failure to scripts via a non-zero exit code,
  // mapped from the first error like the single-key path does.
  const result = await files.delete(opts.keys, buildBulkOptions(opts));
  emit(result, opts);

  if (result.errors?.length) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};

export interface CopyCmdOpts extends CommonRunOpts {
  from: string;
  to: string;
  ifMatch?: string;
  ifNoneMatch?: boolean;
  destIfMatch?: string;
}

export const runCopy = async (opts: CopyCmdOpts): Promise<void> => {
  const condition = buildCopyCondition(opts);

  if (opts.dryRun) {
    return dryRun("copy", { condition, from: opts.from, to: opts.to }, opts);
  }

  const { files } = await loadFiles(opts.global);
  await files.copy(opts.from, opts.to, condition ? { condition } : undefined);
  emit({ copied: true, from: opts.from, to: opts.to }, opts);
};

export interface MoveCmdOpts extends CommonRunOpts {
  from: string;
  to: string;
}

export const runMove = async (opts: MoveCmdOpts): Promise<void> => {
  if (opts.dryRun) {
    return dryRun("move", { from: opts.from, to: opts.to }, opts);
  }

  const { files } = await loadFiles(opts.global);
  await files.move(opts.from, opts.to);
  emit({ from: opts.from, moved: true, to: opts.to }, opts);
};

export interface ListCmdOpts extends CommonRunOpts {
  prefix?: string;
  cursor?: string;
  limit?: number;
  delimiter?: string;
  all?: boolean;
}

export const runList = async (opts: ListCmdOpts): Promise<void> => {
  // --delimiter collapses one level into folders; --all walks the whole tree
  // (SDK `listAll` strips delimiter for exactly this reason). They're
  // contradictory, so reject the combination loudly rather than silently
  // dropping one — mirrors how the SDK's listAll ignores delimiter.
  if (opts.all && opts.delimiter !== undefined) {
    throw new FilesError(
      "Invalid",
      "--delimiter lists one folder level and --all walks the whole tree — pass one, not both"
    );
  }

  if (opts.dryRun) {
    return dryRun(
      "list",
      {
        all: opts.all,
        cursor: opts.cursor,
        delimiter: opts.delimiter,
        limit: opts.limit,
        prefix: opts.prefix,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);

  // --all walks every page transparently (Files.listAll), following the cursor
  // until exhausted. The result has no `cursor` — there's nothing left to page.
  if (opts.all) {
    const items: ReturnType<typeof fileInfoToJson>[] = [];

    for await (const file of files.listAll({
      cursor: opts.cursor,
      limit: opts.limit,
      prefix: opts.prefix,
    })) {
      items.push(fileInfoToJson(file));
    }

    emit({ items }, opts);

    return;
  }

  const result = await files.list({
    cursor: opts.cursor,
    ...(opts.delimiter !== undefined && { delimiter: opts.delimiter }),
    limit: opts.limit,
    prefix: opts.prefix,
  });

  emit(
    {
      cursor: result.cursor,
      items: result.items.map(fileInfoToJson),
      // Mirror the SDK: `prefixes` is present only when a delimiter turned up
      // folders, omitted otherwise.
      ...(result.prefixes && { prefixes: result.prefixes }),
    },
    opts
  );
};

export interface SearchCmdOpts extends CommonRunOpts {
  pattern: string;
  match?: SearchMatch;
  regex?: boolean;
  prefix?: string;
  limit?: number;
  maxResults?: number;
  caseInsensitive?: boolean;
}

export const runSearch = async (opts: SearchCmdOpts): Promise<void> => {
  if (opts.regex && opts.match !== undefined && opts.match !== "regex") {
    throw new FilesError(
      "Invalid",
      `--regex is shorthand for --match regex and contradicts --match ${opts.match} — pass one`
    );
  }

  // `--regex` is shorthand for `--match regex`; otherwise honor `--match`
  // (default glob). Patterns over the CLI/MCP are always strings.
  const match: SearchMatch = opts.regex ? "regex" : (opts.match ?? "glob");

  if (opts.dryRun) {
    return dryRun(
      "search",
      {
        caseInsensitive: opts.caseInsensitive,
        limit: opts.limit,
        match,
        maxResults: opts.maxResults,
        pattern: opts.pattern,
        prefix: opts.prefix,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);

  // search walks every page under the (inferred or explicit) prefix, following
  // the cursor, so the result has no `cursor`. Mirrors `list --all`.
  const items: ReturnType<typeof fileInfoToJson>[] = [];

  for await (const file of files.search(opts.pattern, {
    caseInsensitive: opts.caseInsensitive,
    limit: opts.limit,
    match,
    maxResults: opts.maxResults,
    prefix: opts.prefix,
  })) {
    items.push(fileInfoToJson(file));
  }

  emit({ items }, opts);
};

export interface UrlCmdOpts extends CommonRunOpts {
  key: string;
  expiresIn?: number;
  responseContentDisposition?: string;
}

export const runUrl = async (opts: UrlCmdOpts): Promise<void> => {
  if (opts.dryRun) {
    return dryRun(
      "url",
      {
        expiresIn: opts.expiresIn,
        key: opts.key,
        responseContentDisposition: opts.responseContentDisposition,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);

  const url = await files.url(opts.key, {
    expiresIn: opts.expiresIn,
    responseContentDisposition: opts.responseContentDisposition,
  });

  emit({ key: opts.key, url }, opts);
};

export const runCapabilities = async (opts: CommonRunOpts): Promise<void> => {
  // Pure introspection of the configured adapter — no provider round-trip, so
  // there's nothing to dry-run.
  const { files } = await loadFiles(opts.global);
  emit(files.capabilities, opts);
};

export interface EventsParseCmdOpts extends CommonRunOpts {
  /** The delivery to parse; stdin when omitted. */
  file?: string;
  /** Read this format, overriding (or standing in for) the provider's. */
  format?: EventFormat;
  /**
   * Delivery headers as `name: value`, for formats that read them (Appwrite
   * puts the event type in `X-Appwrite-Webhook-Events`).
   */
  header?: string[];
}

const parseHeaders = (raw: readonly string[]): Headers => {
  const headers = new Headers();

  for (const line of raw) {
    const colon = line.indexOf(":");

    if (colon <= 0) {
      throw new FilesError(
        "Invalid",
        `--header must be "name: value", got: ${line}`
      );
    }

    try {
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    } catch (error) {
      // `Headers` throws a TypeError for a name or value HTTP doesn't allow,
      // which would otherwise exit with the retryable Provider code.
      throw new FilesError(
        "Invalid",
        `--header is not a valid HTTP header: ${line}`,
        error
      );
    }
  }

  return headers;
};

/**
 * Print the `FileEvent`s a notification delivery normalizes to — for
 * debugging a payload before wiring up `files-sdk/events`. A configured
 * provider supplies the adapter (its bucket, its `--key-prefix` key mapping,
 * the config some parsers read) and, unless `--format` overrides it, the
 * format. With only `--format`, no provider is needed.
 */
export const runEventsParse = async (
  opts: EventsParseCmdOpts
): Promise<void> => {
  if (opts.file === undefined && process.stdin.isTTY) {
    throw new FilesError(
      "Invalid",
      "events parse: pass the delivery as a file or pipe it on stdin"
    );
  }

  const body =
    opts.file === undefined
      ? await readText(process.stdin)
      : await readFile(opts.file, "utf-8");

  const { prefix } = opts.global;

  const hasProvider =
    opts.global.provider !== undefined ||
    // Empty counts as unset, as it does when the provider is loaded.
    Boolean(process.env.FILES_SDK_PROVIDER);

  const loaded =
    hasProvider || !opts.format ? await loadFiles(opts.global) : undefined;

  const adapter = loaded ? loaded.files.adapter : memory();

  const files = createFiles({
    adapter,
    plugins: [events(opts.format ? { format: opts.format } : {})],
    ...(prefix !== undefined && { prefix }),
  });

  const input =
    opts.header && opts.header.length > 0
      ? new Request("http://localhost/", {
          body,
          headers: parseHeaders(opts.header),
          method: "POST",
        })
      : body;

  emit(await files.events.parse(input), opts);
};

export interface SignUploadCmdOpts extends CommonRunOpts {
  key: string;
  expiresIn: number;
  contentType?: string;
  maxSize?: number;
  minSize?: number;
}

export const runSignUpload = async (opts: SignUploadCmdOpts): Promise<void> => {
  // commander has already coerced expiresIn to a finite integer via intArg
  // and requiredOption enforces presence — only the sign check is left.
  if (opts.expiresIn <= 0) {
    throw new FilesError(
      "Invalid",
      "--expires-in must be a positive number of seconds"
    );
  }

  if (opts.dryRun) {
    return dryRun(
      "sign-upload",
      {
        contentType: opts.contentType,
        expiresIn: opts.expiresIn,
        key: opts.key,
        maxSize: opts.maxSize,
        minSize: opts.minSize,
      },
      opts
    );
  }

  const { files } = await loadFiles(opts.global);

  const signed = await files.signedUploadUrl(opts.key, {
    contentType: opts.contentType,
    expiresIn: opts.expiresIn,
    maxSize: opts.maxSize,
    minSize: opts.minSize,
  });

  emit({ key: opts.key, ...signed }, opts);
};

export interface TransferCmdOpts extends CommonRunOpts {
  /** Destination provider config as JSON — a {@link GlobalCliOptions} blob. */
  to: string;
  prefix?: string;
  /** `false` only when `--no-overwrite` was passed; otherwise overwrite (the default). */
  overwrite?: boolean;
  limit?: number;
  concurrency?: number;
  stopOnError?: boolean;
}

export const runTransfer = async (opts: TransferCmdOpts): Promise<void> => {
  // The source comes from the standard global flags (so the global
  // --key-prefix scopes it); the destination is a separate provider, supplied
  // as a JSON blob of the same option shape.
  const destConfig = parseProviderOptions(opts.to, "--to");

  if (opts.dryRun) {
    return dryRun(
      "transfer",
      {
        limit: opts.limit,
        overwrite: opts.overwrite,
        prefix: opts.prefix,
        // Validates the destination provider name without constructing it.
        to: describeProvider(destConfig),
      },
      opts
    );
  }

  const [source, dest] = await Promise.all([
    loadFiles(opts.global),
    loadFiles(destConfig),
  ]);

  const result = await transfer(source.files, dest.files, {
    ...(opts.prefix !== undefined && { prefix: opts.prefix }),
    ...(opts.overwrite === false && { overwrite: false }),
    ...(opts.limit !== undefined && { limit: opts.limit }),
    ...buildBulkOptions(opts),
    // transformKey can't be expressed as a flag; identity is the only mapping
    // reachable from the CLI. onProgress streams to stderr under --verbose so
    // it never pollutes the JSON result on stdout.
    ...(opts.verbose && {
      onProgress: ({ done, total, key, status }) =>
        process.stderr.write(`${done}/${total} ${status} ${key}\n`),
    }),
  });

  emit(result, opts);

  if (result.errors?.length) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};

export interface SyncCmdOpts extends CommonRunOpts {
  /** Destination provider config as JSON — a {@link GlobalCliOptions} blob. */
  to: string;
  prefix?: string;
  destPrefix?: string;
  /** Mirror mode — delete destination keys the source no longer has. */
  prune?: boolean;
  /** Change detection. The function form of `compare` isn't reachable from a flag. */
  compare?: "etag" | "size";
  limit?: number;
  concurrency?: number;
  stopOnError?: boolean;
}

export const runSync = async (opts: SyncCmdOpts): Promise<void> => {
  // Same shape as `transfer`: the source comes from the global flags, the
  // destination is a separate provider supplied as a JSON blob.
  const destConfig = parseProviderOptions(opts.to, "--to");

  // Unlike `transfer`, `--dry-run` here is *not* a no-network echo: a mirror
  // dry run lists both sides and returns the real reconciliation plan (what
  // would be uploaded / skipped / pruned) without mutating anything — that
  // preview is the whole point. So both providers load even under `--dry-run`.
  const [source, dest] = await Promise.all([
    loadFiles(opts.global),
    loadFiles(destConfig),
  ]);

  const result = await sync(source.files, dest.files, {
    ...(opts.prefix !== undefined && { prefix: opts.prefix }),
    ...(opts.destPrefix !== undefined && { destPrefix: opts.destPrefix }),
    ...(opts.prune && { prune: true }),
    ...(opts.compare !== undefined && { compare: opts.compare }),
    ...(opts.dryRun && { dryRun: true }),
    ...(opts.limit !== undefined && { limit: opts.limit }),
    ...buildBulkOptions(opts),
    // transformKey can't be expressed as a flag. onProgress streams to stderr
    // under --verbose so it never pollutes the JSON result on stdout.
    ...(opts.verbose && {
      onProgress: ({ done, total, key, status }) =>
        process.stderr.write(`${done}/${total} ${status} ${key}\n`),
    }),
  });

  emit(result, opts);

  if (result.errors?.length) {
    // Set the exit code rather than exiting: process.exit() right after a
    // large emit() can truncate piped stdout mid-payload (POSIX pipe writes
    // are asynchronous). The process ends once stdout drains.
    process.exitCode = exitCode(result.errors[0]?.error.code ?? "Provider");
  }
};
