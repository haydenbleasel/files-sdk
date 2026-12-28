import { Command, InvalidArgumentError, Option } from "commander";

import { EVENT_FORMATS } from "../events/index.js";
import { FilesError } from "../internal/errors.js";
import {
  runCapabilities,
  runCopy,
  runDelete,
  runDownload,
  runEventsParse,
  runExists,
  runHead,
  runList,
  runMove,
  runSearch,
  runSignUpload,
  runSync,
  runTransfer,
  runUpload,
  runUrl,
} from "./commands.js";
import type {
  CommonRunOpts,
  CopyCmdOpts,
  DeleteCmdOpts,
  DownloadCmdOpts,
  EventsParseCmdOpts,
  HeadCmdOpts,
  KeyList,
  ListCmdOpts,
  MoveCmdOpts,
  SearchCmdOpts,
  SignUploadCmdOpts,
  SyncCmdOpts,
  TransferCmdOpts,
  UploadCmdOpts,
  UrlCmdOpts,
} from "./commands.js";
import { fail, parseJsonObject, parseProviderOptions } from "./io.js";
import type { OutputOpts } from "./io.js";
import { isModuleNotFound } from "./loader.js";
import type { GlobalCliOptions } from "./loader.js";
// Type-only — runtime load is the dynamic `import("./mcp.js")` below so the
// optional `@modelcontextprotocol/sdk` dep stays lazy.
// oxlint-disable-next-line sonarjs/no-wildcard-import -- type-only namespace import of the lazily-loaded MCP module; the runtime load stays a dynamic import()
import type * as McpModule from "./mcp.js";
import { PROVIDER_NAMES } from "./registry.js";
import { readPackageVersion } from "./version.js";

const VERSION = readPackageVersion();

// Flag/description literals reused across many commands, hoisted to keep the
// option definitions consistent (and satisfy no-duplicate-string).
const CONCURRENCY_FLAG = "--concurrency <n>";
const STOP_ON_ERROR_FLAG = "--stop-on-error";
const IF_MATCH_FLAG = "--if-match <etag>";
const STOP_FIRST_FAILURE_MANY_DESC = "stop at the first failure (many keys)";
const PREFIX_FLAG = "--prefix <prefix>";
const LIMIT_FLAG = "--limit <n>";
const TO_JSON_FLAG = "--to <json>";

const intArg = (raw: string): number => {
  // Strict: `parseInt` would silently truncate trailing garbage, turning
  // `--part-size 5MB` into 5 bytes, `--timeout 1s` into 1ms, `--limit 1.9`
  // into 1.
  // commander turns an InvalidArgumentError into a usage error (exit 2, with
  // help); a plain throw would escape it and be reported as a backend failure.
  if (!/^-?\d+$/u.test(raw.trim())) {
    throw new InvalidArgumentError(`expected an integer, got: ${raw}`);
  }

  // oxlint-disable-next-line unicorn/prefer-number-coercion -- explicit radix parseInt is clearer here than Math.trunc(Number(raw))
  return Number.parseInt(raw, 10);
};

const collect = (value: string, prev: string[] | undefined): string[] => {
  const arr = prev ?? [];
  arr.push(value);

  return arr;
};

/** The optional `mcp --to` destination: absent flag → no destination. */
const parseDestination = (raw?: string): GlobalCliOptions | undefined =>
  raw === undefined ? undefined : parseProviderOptions(raw, "--to");

// Pulled out so the missing-optional-dep branch is unit-testable without
// having to make `await import("./mcp.js")` reject — Bun's `mock.module`
// factory can't cleanly model a rejecting dynamic import across test files.
// Anything other than a module-not-found error passes through unchanged (the
// caller rethrows it), hence the generic.
export const rewrapMcpLoadError = <C>(cause: C): Error | C => {
  if (isModuleNotFound(cause)) {
    // `Unsupported`: a setup problem in this install, not a backend failure,
    // so it exits like a usage error. `zod` is named too: it's an optional
    // peer, so a strict installer (pnpm) can leave it out even though the
    // MCP SDK itself is present.
    return new FilesError(
      "Unsupported",
      "the `mcp` subcommand requires `@modelcontextprotocol/sdk` and `zod` — install them with `npm install @modelcontextprotocol/sdk zod`",
      cause
    );
  }

  return cause;
};

// commander has no first-class "groups" — labels are achieved by tagging each
// flag's description with a bracketed prefix so `--help` sorts visually.
const G = {
  AZURE: "[azure]",
  BACKBLAZE: "[backblaze-b2]",
  COMMON: "[common]",
  FS: "[fs]",
  GCS: "[gcs]",
  NETLIFY: "[netlify-blobs]",
  OUTPUT: "[output]",
  R2: "[r2]",
  S3: "[s3-family]",
  SHARED: "[multi-provider]",
  SUPABASE: "[supabase]",
  VERCEL: "[vercel-blob]",
} as const;

const buildGlobal = (program: Command): void => {
  program
    .option(
      "--provider <name>",
      `${G.COMMON} storage provider (one of: ${PROVIDER_NAMES.join(", ")}) — falls back to FILES_SDK_PROVIDER`
    )
    .option(
      "--config-json <json>",
      `${G.COMMON} raw adapter options as JSON (escape hatch for the long tail)`
    )
    .option(
      "--key-prefix <prefix>",
      `${G.COMMON} scope every operation under this key prefix (instance prefix; distinct from the per-call \`list --prefix\` filter)`
    )
    .option(
      "--timeout <ms>",
      `${G.COMMON} per-attempt timeout in milliseconds`,
      intArg
    )
    .option(
      "--retries <n>",
      `${G.COMMON} retry provider failures up to n times`,
      intArg
    )
    // S3 family + GCS-style buckets
    .option(
      "--bucket <name>",
      `${G.SHARED} bucket / container name (S3 family, GCS, Supabase, Azure via --container)`
    )
    .option("--region <region>", `${G.S3} region (S3 family)`)
    .option(
      "--endpoint <url>",
      `${G.SHARED} endpoint (S3 family, Azure; required for MinIO, RustFS, iDrive e2, s3-fetch)`
    )
    .option("--force-path-style", `${G.S3} force path-style URLs`)
    .option("--access-key-id <id>", `${G.S3} access key id`)
    .option("--secret-access-key <secret>", `${G.S3} secret access key`)
    .option(
      "--session-token <token>",
      `${G.S3} STS session token (s3 and s3-fetch only)`
    )
    .option(
      "--public-base-url <url>",
      `${G.SHARED} origin for a plain url(), which then returns a permanent link (S3 family, R2, GCS, Azure, Supabase, Firebase, Box, Dropbox, Bunny, FTP, SFTP, WebDAV, PocketBase); on adapters that can sign, --expires-in still signs`
    )
    .option(
      "--default-url-expires-in <seconds>",
      `${G.SHARED} default url() expiry (signing adapters)`,
      intArg
    )
    // Filesystem
    .option(
      "--root <dir>",
      `${G.SHARED} root directory (fs, FTP, SFTP, WebDAV)`
    )
    .option("--url-base-url <url>", `${G.FS} url() prefix`)
    // Token-based providers
    .option(
      "--token <token>",
      `${G.SHARED} API token (vercel-blob, netlify-blobs, uploadthing, dropbox)`
    )
    .addOption(
      new Option("--access <mode>", `${G.VERCEL} access mode`).choices([
        "public",
        "private",
      ])
    )
    // Azure
    .option("--account-name <name>", `${G.AZURE} storage account name`)
    .option("--account-key <key>", `${G.AZURE} storage account key`)
    .option("--container <name>", `${G.AZURE} container name`)
    .option("--connection-string <conn>", `${G.AZURE} connection string`)
    // Netlify Blobs
    .option("--site-id <id>", `${G.NETLIFY} site id`)
    .option("--store-name <name>", `${G.NETLIFY} store name`)
    // Cloudflare R2
    .option("--account-id <id>", `${G.R2} Cloudflare account id`)
    // Supabase
    .option("--url <url>", `${G.SUPABASE} project URL`)
    .option("--service-role-key <key>", `${G.SUPABASE} service role key`)
    // Backblaze B2 (native key flow; S3-compat path uses --access-key-id)
    .option("--application-key-id <id>", `${G.BACKBLAZE} application key id`)
    .option("--application-key <key>", `${G.BACKBLAZE} application key`)
    // Google Cloud Storage
    .option("--project-id <id>", `${G.GCS} project id`)
    .option("--key-filename <path>", `${G.GCS} service-account key file`)
    // output / behavior
    .option("--no-json", `${G.OUTPUT} human-readable output instead of JSON`)
    .option("--pretty", `${G.OUTPUT} indent JSON output`)
    .option(
      "--verbose",
      `${G.OUTPUT} include extra detail (stack traces, request info)`
    )
    .option(
      "--dry-run",
      `${G.OUTPUT} print what would happen without writing anything (sync still lists both providers to plan)`
    );
};

interface RawGlobalFlags {
  provider?: string;
  configJson?: string;
  keyPrefix?: string;
  timeout?: number;
  retries?: number;
  bucket?: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  publicBaseUrl?: string;
  defaultUrlExpiresIn?: number;
  root?: string;
  urlBaseUrl?: string;
  token?: string;
  access?: "public" | "private";
  accountName?: string;
  accountKey?: string;
  container?: string;
  connectionString?: string;
  siteId?: string;
  storeName?: string;
  accountId?: string;
  url?: string;
  serviceRoleKey?: string;
  applicationKeyId?: string;
  applicationKey?: string;
  projectId?: string;
  keyFilename?: string;
  json?: boolean;
  pretty?: boolean;
  verbose?: boolean;
  dryRun?: boolean;
}

// commander merges parent options when getOptionValue is called on the child —
// use optsWithGlobals() which walks the chain.
const rawFlags = (cmd: Command): RawGlobalFlags =>
  cmd.optsWithGlobals<RawGlobalFlags>();

/**
 * The output flags. Resolved on their own because they can't fail, so an
 * error in the rest of the global flags (a malformed `--config-json`) is still
 * reported in the format the user asked for.
 */
const resolveOutput = (raw: RawGlobalFlags): OutputOpts => ({
  json: raw.json !== false,
  pretty: raw.pretty === true,
  verbose: raw.verbose === true,
});

/** The provider config from the global flags. Throws on a bad `--config-json`. */
const resolveGlobal = (raw: RawGlobalFlags): GlobalCliOptions => ({
  access: raw.access,
  accessKeyId: raw.accessKeyId,
  accountId: raw.accountId,
  accountKey: raw.accountKey,
  accountName: raw.accountName,
  applicationKey: raw.applicationKey,
  applicationKeyId: raw.applicationKeyId,
  bucket: raw.bucket,
  configJson: parseJsonObject(raw.configJson, "--config-json"),
  connectionString: raw.connectionString,
  container: raw.container,
  defaultUrlExpiresIn: raw.defaultUrlExpiresIn,
  endpoint: raw.endpoint,
  forcePathStyle: raw.forcePathStyle,
  keyFilename: raw.keyFilename,
  prefix: raw.keyPrefix,
  projectId: raw.projectId,
  provider: raw.provider,
  publicBaseUrl: raw.publicBaseUrl,
  region: raw.region,
  retries: raw.retries,
  root: raw.root,
  secretAccessKey: raw.secretAccessKey,
  serviceRoleKey: raw.serviceRoleKey,
  sessionToken: raw.sessionToken,
  siteId: raw.siteId,
  storeName: raw.storeName,
  timeout: raw.timeout,
  token: raw.token,
  url: raw.url,
  urlBaseUrl: raw.urlBaseUrl,
});

/**
 * A command's own option bag as commander hands it to the action: the run
 * options minus the common flags (resolved from the global chain) and minus
 * the positionals (passed separately).
 */
type Flags<O extends CommonRunOpts, Positional extends keyof O = never> = Omit<
  O,
  keyof CommonRunOpts | Positional
>;

/**
 * Adapt a `run*` command to a commander action. Commander calls an action with
 * the positional arguments, then the command's option bag, then the owning
 * `Command` — all untyped. Each `buildOpts` declares the positional and option
 * types its command registered and assembles the run options from them; the
 * common flags (output, --dry-run, provider config) are resolved here from the
 * global option chain.
 */
const wrap =
  <A extends unknown[], O extends CommonRunOpts>(
    fn: (opts: O) => Promise<void>,
    buildOpts: (common: CommonRunOpts, ...args: A) => O
  ) =>
  async (...args: [...A, Command]): Promise<void> => {
    // SAFETY: commander always passes the owning Command as the final action
    // argument, after the positionals and the option bag.
    const cmd = args.at(-1) as Command;
    // SAFETY: everything before that trailing Command is the positional/option
    // tuple the command registered, which `buildOpts` declares as `A`.
    const commandArgs = args.slice(0, -1) as A;
    const raw = rawFlags(cmd);
    const out = resolveOutput(raw);

    try {
      const common: CommonRunOpts = {
        ...out,
        dryRun: raw.dryRun === true,
        global: resolveGlobal(raw),
      };

      await fn(buildOpts(common, ...commandArgs));
    } catch (error) {
      fail(error, out);
    }
  };

const bulkBuilder = (
  common: CommonRunOpts,
  keys: KeyList,
  opts: Flags<HeadCmdOpts, "keys">
): HeadCmdOpts => ({
  ...common,
  concurrency: opts.concurrency,
  keys,
  stopOnError: opts.stopOnError,
});

interface McpFlags {
  maxScan?: number;
  maxResults?: number;
  maxResultBytes?: number;
  allowWrites?: boolean;
  to?: string;
}

/**
 * Build the CLI. `loadMcp` is injectable so tests can supply a stub MCP module
 * without globally mocking `./mcp.js` — a process-wide `mock.module` there leaks
 * into other test files and can't be reliably reverted. When omitted, the `mcp`
 * subcommand lazily dynamic-imports the module, so the optional
 * `@modelcontextprotocol/sdk` dependency is only pulled in when it actually runs.
 */
export const buildProgram = (
  loadMcp?: () => Promise<typeof McpModule>
): Command => {
  const program = new Command();
  program
    .name("files")
    .description(
      `agent-friendly CLI for files-sdk — uniform interface over ${PROVIDER_NAMES.length} object storage providers`
    )
    .version(VERSION)
    .showHelpAfterError()
    // Commander exits 1 on a usage error (unknown flag, missing argument, bad
    // choice), but 1 is this CLI's NotFound / "exists → false" code. Report
    // usage errors as 2, the generic failure code, so a typo can't read as
    // "missing"; --help and --version still exit 0. Set before the
    // subcommands are added so each one inherits it.
    .exitOverride(({ exitCode }) => {
      process.exit(exitCode === 0 ? 0 : 2);
    });

  buildGlobal(program);

  program
    .command("upload [key]")
    .description(
      "upload a file (body via --file or --stdin), or a whole directory via --dir"
    )
    .addOption(
      new Option("--file <path>", "read body from this file").conflicts([
        "stdin",
        "dir",
      ])
    )
    .addOption(
      new Option("--stdin", "read body from stdin").conflicts(["file", "dir"])
    )
    .addOption(
      new Option(
        "--dir <localDir>",
        "upload every file under this directory, keyed by relative path (symlinks inside it are skipped)"
      ).conflicts(["file", "stdin"])
    )
    .option("--content-type <type>", "MIME content type")
    .option("--cache-control <value>", "Cache-Control header")
    // One pair per flag, repeated (`--metadata a=1 --metadata b=2`): a
    // variadic `<kv...>` would swallow the positional key that follows it.
    .option(
      "--metadata <kv>",
      "metadata as a key=value pair (repeat the flag for more)",
      collect
    )
    .option("--multipart", "upload in parallel parts")
    .option(
      "--part-size <bytes>",
      "multipart part size in bytes (implies --multipart)",
      intArg
    )
    .option(
      "--multipart-concurrency <n>",
      "parts uploaded in parallel (implies --multipart)",
      intArg
    )
    .option(CONCURRENCY_FLAG, "parallel uploads for --dir", intArg)
    .option(STOP_ON_ERROR_FLAG, "stop at the first failure (--dir)")
    .addOption(
      new Option(
        "--if-none-match",
        "create only: fail if the key already exists (single key)"
      ).conflicts(["ifMatch", "dir"])
    )
    .addOption(
      new Option(
        IF_MATCH_FLAG,
        "replace only the generation with this ETag (single key)"
      ).conflicts(["ifNoneMatch", "dir"])
    )
    .action(
      wrap(
        runUpload,
        (
          common,
          key: string | undefined,
          opts: Flags<UploadCmdOpts, "key">
        ) => ({
          ...common,
          cacheControl: opts.cacheControl,
          concurrency: opts.concurrency,
          contentType: opts.contentType,
          dir: opts.dir,
          file: opts.file,
          ifMatch: opts.ifMatch,
          ifNoneMatch: opts.ifNoneMatch,
          key,
          metadata: opts.metadata,
          multipart: opts.multipart,
          multipartConcurrency: opts.multipartConcurrency,
          partSize: opts.partSize,
          stdin: opts.stdin,
          stopOnError: opts.stopOnError,
        })
      )
    );

  program
    .command("download <keys...>")
    .description(
      "download one key (--out <path> or --stdout) or many (--out-dir <dir>)"
    )
    .addOption(
      new Option("--out <path>", "write body to this file").conflicts([
        "stdout",
        "outDir",
      ])
    )
    .addOption(
      new Option("--stdout", "stream body to stdout").conflicts([
        "out",
        "outDir",
      ])
    )
    .addOption(
      new Option(
        "--out-dir <dir>",
        "write each key under this directory (for many keys)"
      ).conflicts(["out", "stdout"])
    )
    .option(
      "--range <start-end>",
      "download a byte range (0-based, inclusive), e.g. 0-1023 or 1024- (single key)"
    )
    .option(CONCURRENCY_FLAG, "parallel downloads for many keys", intArg)
    .option(STOP_ON_ERROR_FLAG, STOP_FIRST_FAILURE_MANY_DESC)
    .option(
      IF_MATCH_FLAG,
      "read only the generation with this ETag (single key)"
    )
    .action(
      wrap(
        runDownload,
        (common, keys: KeyList, opts: Flags<DownloadCmdOpts, "keys">) => ({
          ...common,
          concurrency: opts.concurrency,
          ifMatch: opts.ifMatch,
          keys,
          out: opts.out,
          outDir: opts.outDir,
          range: opts.range,
          stdout: opts.stdout,
          stopOnError: opts.stopOnError,
        })
      )
    );

  program
    .command("head <keys...>")
    .description(
      "fetch object metadata (no body); one key throws on failure, many returns a structured result and exits non-zero on any failure"
    )
    .option(CONCURRENCY_FLAG, "parallel lookups for many keys", intArg)
    .option(STOP_ON_ERROR_FLAG, STOP_FIRST_FAILURE_MANY_DESC)
    .action(wrap(runHead, bulkBuilder));

  program
    .command("exists <keys...>")
    .description(
      "check whether keys exist (one key: exit 0 = exists, 1 = missing; many: exit 0 only if every key exists)"
    )
    .option(CONCURRENCY_FLAG, "parallel checks for many keys", intArg)
    .option(STOP_ON_ERROR_FLAG, "stop at the first hard error (many keys)")
    .action(wrap(runExists, bulkBuilder));

  program
    .command("delete <keys...>")
    .description(
      "delete one or many objects (one key throws on failure; many returns a structured result and exits non-zero on any failure; idempotency is adapter-dependent)"
    )
    .option(CONCURRENCY_FLAG, "parallel deletes for many keys", intArg)
    .option(STOP_ON_ERROR_FLAG, STOP_FIRST_FAILURE_MANY_DESC)
    .option(
      IF_MATCH_FLAG,
      "delete only the generation with this ETag (single key)"
    )
    .action(
      wrap(
        runDelete,
        (common, keys: KeyList, opts: Flags<DeleteCmdOpts, "keys">) => ({
          ...bulkBuilder(common, keys, opts),
          ifMatch: opts.ifMatch,
        })
      )
    );

  program
    .command("copy <from> <to>")
    .description(
      "server-side copy from one key to another (conditional with --if-match plus --if-none-match or --dest-if-match)"
    )
    .option(IF_MATCH_FLAG, "copy only while the source has this ETag")
    .addOption(
      new Option(
        "--if-none-match",
        "create the destination: fail if it already exists"
      ).conflicts(["destIfMatch"])
    )
    .addOption(
      new Option(
        "--dest-if-match <etag>",
        "replace only the destination generation with this ETag"
      ).conflicts(["ifNoneMatch"])
    )
    .action(
      wrap(
        runCopy,
        (
          common,
          from: string,
          to: string,
          opts: Flags<CopyCmdOpts, "from" | "to">
        ) => ({
          ...common,
          destIfMatch: opts.destIfMatch,
          from,
          ifMatch: opts.ifMatch,
          ifNoneMatch: opts.ifNoneMatch,
          to,
        })
      )
    );

  program
    .command("move <from> <to>")
    .description(
      "move (rename) a key — native rename where supported, else copy + delete"
    )
    .action(
      wrap(
        runMove,
        (
          common,
          from: string,
          to: string,
          _opts: Flags<MoveCmdOpts, "from" | "to">
        ) => ({ ...common, from, to })
      )
    );

  program
    .command("capabilities")
    .description(
      "print what the configured adapter can do (range reads, signed URLs, server-side copy, resumable uploads, …) as JSON"
    )
    .action(
      wrap(runCapabilities, (common, _opts: Flags<CommonRunOpts>) => common)
    );

  program
    .command("list")
    .description("list objects (optionally under --prefix, paginated)")
    .option(PREFIX_FLAG, "filter by key prefix")
    .option("--cursor <cursor>", "continuation cursor from a prior page")
    .option(
      LIMIT_FLAG,
      "max items per page (page size, not a total cap)",
      intArg
    )
    .option(
      "--delimiter <delimiter>",
      "collapse keys at this boundary into folders — direct files in `items`, subfolders in `prefixes` (throws on adapters with no folder concept)"
    )
    .option(
      "--all",
      "walk every page, following the cursor, and return all items"
    )
    .action(
      wrap(runList, (common, opts: Flags<ListCmdOpts>) => ({
        ...common,
        all: opts.all,
        cursor: opts.cursor,
        delimiter: opts.delimiter,
        limit: opts.limit,
        prefix: opts.prefix,
      }))
    );

  program
    .command("search <pattern>")
    .description(
      "find objects whose key matches a glob (default), regex, substring, or exact pattern; walks every page"
    )
    .addOption(
      new Option(
        "--match <mode>",
        "how to interpret <pattern>: glob (default), regex, substring, or exact"
      ).choices(["glob", "regex", "substring", "exact"])
    )
    .option("--regex", "shorthand for --match regex")
    .option(
      PREFIX_FLAG,
      "scope the walk to this key prefix (required to bound a regex/substring/case-insensitive search)"
    )
    .option(
      LIMIT_FLAG,
      "page size for the underlying walk (not a cap on results)",
      intArg
    )
    .option("--max-results <n>", "stop after this many matches", intArg)
    .option("--case-insensitive", "match case-insensitively")
    .action(
      wrap(
        runSearch,
        (common, pattern: string, opts: Flags<SearchCmdOpts, "pattern">) => ({
          ...common,
          caseInsensitive: opts.caseInsensitive,
          limit: opts.limit,
          match: opts.match,
          maxResults: opts.maxResults,
          pattern,
          prefix: opts.prefix,
          regex: opts.regex,
        })
      )
    );

  program
    .command("url <key>")
    .description("build a URL (presigned for signing adapters)")
    .option(
      "--expires-in <seconds>",
      "signed URL expiry; fails (Unsupported, exit 2) on adapters that can only return permanent links",
      intArg
    )
    .option(
      "--response-content-disposition <value>",
      "force Content-Disposition on the response (forces signing path)"
    )
    .action(
      wrap(runUrl, (common, key: string, opts: Flags<UrlCmdOpts, "key">) => ({
        ...common,
        expiresIn: opts.expiresIn,
        key,
        responseContentDisposition: opts.responseContentDisposition,
      }))
    );

  program
    .command("sign-upload <key>")
    .description("produce a presigned upload URL/form")
    .requiredOption("--expires-in <seconds>", "URL expiry (required)", intArg)
    .option("--content-type <type>", "expected upload content type")
    .option(
      "--max-size <bytes>",
      "max upload size (enables POST policy)",
      intArg
    )
    .option(
      "--min-size <bytes>",
      "min upload size (only used with --max-size)",
      intArg
    )
    .action(
      wrap(
        runSignUpload,
        (common, key: string, opts: Flags<SignUploadCmdOpts, "key">) => ({
          ...common,
          contentType: opts.contentType,
          expiresIn: opts.expiresIn,
          key,
          maxSize: opts.maxSize,
          minSize: opts.minSize,
        })
      )
    );

  program
    .command("transfer")
    .description(
      "copy every object from the configured (source) provider to another (--to), streaming each body across backends"
    )
    .requiredOption(
      TO_JSON_FLAG,
      'destination provider options as JSON (same shape as the global flags, e.g. \'{"provider":"r2","bucket":"new","accountId":"..."}\')'
    )
    .option(PREFIX_FLAG, "only transfer keys under this prefix")
    .option("--no-overwrite", "skip keys already present at the destination")
    .option(LIMIT_FLAG, "page size for the source walk", intArg)
    .option(CONCURRENCY_FLAG, "parallel transfers", intArg)
    .option(STOP_ON_ERROR_FLAG, "stop at the first failure")
    .action(
      wrap(runTransfer, (common, opts: Flags<TransferCmdOpts>) => ({
        ...common,
        concurrency: opts.concurrency,
        limit: opts.limit,
        overwrite: opts.overwrite,
        prefix: opts.prefix,
        stopOnError: opts.stopOnError,
        to: opts.to,
      }))
    );

  program
    .command("sync")
    .description(
      "mirror the configured (source) provider onto another (--to): upload new or changed objects, skip unchanged ones, and optionally prune extraneous destination keys"
    )
    .requiredOption(
      TO_JSON_FLAG,
      'destination provider options as JSON (same shape as the global flags, e.g. \'{"provider":"r2","bucket":"backup","accountId":"..."}\')'
    )
    .option(PREFIX_FLAG, "only mirror keys under this prefix")
    .option(
      "--dest-prefix <prefix>",
      "scope the destination walk (compare + prune) to this prefix (defaults to --prefix)"
    )
    .option(
      "--prune",
      "delete destination keys the source no longer has (mirror mode — destructive)"
    )
    .addOption(
      new Option(
        "--compare <mode>",
        "how an existing destination object is judged up to date"
      ).choices(["etag", "size"])
    )
    .option(
      LIMIT_FLAG,
      "page size for the source and destination walks",
      intArg
    )
    .option(CONCURRENCY_FLAG, "parallel uploads", intArg)
    .option(STOP_ON_ERROR_FLAG, "stop at the first failure")
    .action(
      wrap(runSync, (common, opts: Flags<SyncCmdOpts>) => ({
        ...common,
        compare: opts.compare,
        concurrency: opts.concurrency,
        destPrefix: opts.destPrefix,
        limit: opts.limit,
        prefix: opts.prefix,
        prune: opts.prune,
        stopOnError: opts.stopOnError,
        to: opts.to,
      }))
    );

  const eventsCommand = program
    .command("events")
    .description("work with storage notifications (files-sdk/events)");

  eventsCommand
    .command("parse [file]")
    .description(
      "print the events a bucket notification delivery (a webhook body, an SQS/Queue/Pub/Sub message, …) normalizes to; reads stdin when no file is given"
    )
    .addOption(
      new Option(
        "--format <format>",
        "read this notification format (overrides the provider's; no provider needed)"
      ).choices([...EVENT_FORMATS])
    )
    .option(
      "--header <header>",
      'a delivery header as "name: value" (repeatable), for formats that read headers, like appwrite',
      collect
    )
    .action(
      wrap(
        runEventsParse,
        (
          common,
          file: string | undefined,
          opts: Flags<EventsParseCmdOpts, "file">
        ) => ({ ...common, file, format: opts.format, header: opts.header })
      )
    );

  program
    .command("mcp")
    .description("start a read-only MCP server on stdio")
    .option(
      "--allow-writes",
      "also expose mutating MCP tools: upload, delete, copy, move, sign-upload; transfer and sync require --to"
    )
    .option(
      TO_JSON_FLAG,
      "operator-trusted destination provider options for MCP transfer/sync"
    )
    .option(
      "--max-scan <n>",
      "maximum entries scanned per MCP list/search (10000)",
      intArg
    )
    .option(
      "--max-results <n>",
      "maximum results per MCP list/search (1000)",
      intArg
    )
    .option(
      "--max-result-bytes <n>",
      "maximum JSON bytes per MCP list/search (1048576)",
      intArg
    )
    .action(async (opts: McpFlags, cmd: Command) => {
      const raw = rawFlags(cmd);
      const out = resolveOutput(raw);

      try {
        const global = resolveGlobal(raw);
        const destination = parseDestination(opts.to);

        // The tools have no dry-run mode, so honoring one flag means breaking
        // the other's promise.
        if (raw.dryRun && opts.allowWrites) {
          throw new FilesError(
            "Invalid",
            "--dry-run cannot be combined with `mcp --allow-writes`: the server's tools really write. Drop --allow-writes for a read-only server"
          );
        }

        // `@modelcontextprotocol/sdk` is an optional dependency — pulling
        // it in lazily means library-only consumers don't pay the install
        // cost. If it's missing, give a clearer hint than the raw
        // ERR_MODULE_NOT_FOUND.
        let mcp: typeof McpModule;

        try {
          mcp = await (loadMcp ? loadMcp() : import("./mcp.js"));
        } catch (loadError) {
          throw rewrapMcpLoadError(loadError);
        }

        await mcp.startMcpServer({
          allowWrites: opts.allowWrites === true,
          maxScan: opts.maxScan,
          maxResults: opts.maxResults,
          maxResultBytes: opts.maxResultBytes,
          destination,
          global,
        });
      } catch (error) {
        fail(error, out);
      }
    });

  return program;
};
