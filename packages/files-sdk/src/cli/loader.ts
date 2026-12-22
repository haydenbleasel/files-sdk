import { Files } from "../index.js";
import type { FilesOptions } from "../index.js";
import { FilesError } from "../internal/errors.js";
import { isObject } from "../internal/is.js";
import { getProvider } from "../providers/index.js";
import { PROVIDER_NAMES, PROVIDERS } from "./registry.js";
import type { ProviderOpts, ProviderRegistration } from "./registry.js";

/**
 * Flat runtime configuration shared by every provider — one optional field per
 * CLI shortcut flag, plus a `configJson` passthrough blob.
 *
 * NOTE: this type (and {@link LoadResult} / {@link loadFiles}) is re-exported
 * as public API through the `files-sdk/loader` subpath. Renaming or removing a
 * field here is a breaking change for package consumers, not just a CLI flag
 * tweak.
 */
export interface GlobalCliOptions {
  provider?: string;
  /**
   * Scope every operation under this key prefix — maps to `FilesOptions.prefix`
   * on the constructed {@link Files} instance, not the per-call `list` filter.
   */
  prefix?: string;
  /**
   * Per-attempt timeout in milliseconds, applied to every command as the
   * instance default ({@link OperationOptions.timeout}).
   */
  timeout?: number;
  /**
   * Retry provider failures up to this many times, applied to every command
   * as the instance default ({@link OperationOptions.retries}).
   */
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
  /**
   * Raw adapter options (`--config-json`), passed through to the adapter
   * factory beneath the typed flags. Its shape is the adapter's to validate.
   */
  // oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type -- public `files-sdk/loader` API: an open option bag by design, and consumers may pass non-JSON values (a custom fetch, nested credentials); narrowing it would break them
  configJson?: Record<string, unknown>;
}

/**
 * Every {@link GlobalCliOptions} key, for checking configuration that arrives
 * as JSON (`--to`), where a misspelled key would otherwise be dropped. The
 * `Record` type makes adding an option without listing it here a type error,
 * and `cli-program.test.ts` checks the list against the global flags.
 */
export const PROVIDER_OPTION_KEYS: Record<keyof GlobalCliOptions, true> = {
  access: true,
  accessKeyId: true,
  accountId: true,
  accountKey: true,
  accountName: true,
  applicationKey: true,
  applicationKeyId: true,
  bucket: true,
  configJson: true,
  connectionString: true,
  container: true,
  defaultUrlExpiresIn: true,
  endpoint: true,
  forcePathStyle: true,
  keyFilename: true,
  prefix: true,
  projectId: true,
  provider: true,
  publicBaseUrl: true,
  region: true,
  retries: true,
  root: true,
  secretAccessKey: true,
  serviceRoleKey: true,
  sessionToken: true,
  siteId: true,
  storeName: true,
  timeout: true,
  token: true,
  url: true,
  urlBaseUrl: true,
};

/** The `--provider` slug a call resolved to, and its registry entry. */
interface PickedProvider {
  entry: ProviderRegistration;
  name: string;
}

const pickProvider = (opts: GlobalCliOptions): PickedProvider => {
  const name = opts.provider ?? process.env.FILES_SDK_PROVIDER;

  if (!name) {
    throw new FilesError(
      "Invalid",
      `--provider is required (or set FILES_SDK_PROVIDER). One of: ${PROVIDER_NAMES.join(", ")}`
    );
  }

  // Own keys only: `in` would also accept prototype names like `toString`.
  const entry = Object.hasOwn(PROVIDERS, name) ? PROVIDERS[name] : undefined;

  if (!entry) {
    throw new FilesError(
      "Invalid",
      `unknown provider "${name}". One of: ${PROVIDER_NAMES.join(", ")}`
    );
  }

  if (opts.sessionToken && !entry.sessionToken) {
    const supported = PROVIDER_NAMES.filter(
      (provider) => PROVIDERS[provider]?.sessionToken
    );

    throw new FilesError(
      "Unsupported",
      `the "${name}" provider doesn't take a session token (--session-token); only ${supported.join(", ")} do`
    );
  }

  return { entry, name };
};

const toProviderOpts = (opts: GlobalCliOptions): ProviderOpts => ({
  access: opts.access,
  accessKeyId: opts.accessKeyId,
  accountId: opts.accountId,
  accountKey: opts.accountKey,
  accountName: opts.accountName,
  applicationKey: opts.applicationKey,
  applicationKeyId: opts.applicationKeyId,
  bucket: opts.bucket,
  connectionString: opts.connectionString,
  container: opts.container,
  defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
  endpoint: opts.endpoint,
  extra: opts.configJson,
  forcePathStyle: opts.forcePathStyle,
  keyFilename: opts.keyFilename,
  projectId: opts.projectId,
  publicBaseUrl: opts.publicBaseUrl,
  region: opts.region,
  root: opts.root,
  secretAccessKey: opts.secretAccessKey,
  serviceRoleKey: opts.serviceRoleKey,
  sessionToken: opts.sessionToken,
  siteId: opts.siteId,
  storeName: opts.storeName,
  token: opts.token,
  url: opts.url,
  urlBaseUrl: opts.urlBaseUrl,
});

/**
 * The constructed client and resolved provider slug. Public API via
 * `files-sdk/loader` (see the note on {@link GlobalCliOptions}).
 */
export interface LoadResult {
  files: Files;
  provider: string;
}

/** Whether a failed `import()` failed because the package isn't installed. */
export const isModuleNotFound = (cause: unknown): boolean => {
  const code = isObject(cause) && "code" in cause ? cause.code : undefined;

  return code === "ERR_MODULE_NOT_FOUND" || code === "MODULE_NOT_FOUND";
};

export const loadFiles = async (
  opts: GlobalCliOptions
): Promise<LoadResult> => {
  const { entry, name: provider } = pickProvider(opts);

  try {
    const adapter = await entry.load(toProviderOpts(opts));
    // `prefix` / `timeout` / `retries` are Files-instance concerns, not adapter
    // config, so they're threaded straight into the constructor (omitted when
    // unset so the SDK defaults stand). `retries` is a bare count, which
    // RetryOptions accepts as `{ max }`.
    const filesOpts: FilesOptions<typeof adapter> = { adapter };

    if (opts.prefix !== undefined) {
      filesOpts.prefix = opts.prefix;
    }

    if (opts.timeout !== undefined) {
      filesOpts.timeout = opts.timeout;
    }

    if (opts.retries !== undefined) {
      filesOpts.retries = opts.retries;
    }

    return { files: new Files(filesOpts), provider };
  } catch (error) {
    // The adapter's SDK is an optional peer that isn't installed: a setup
    // problem in this install, not a backend failure, so it exits like a
    // usage error and says what to install.
    if (isModuleNotFound(error)) {
      const peers = getProvider(provider)?.peerDeps ?? [];

      const hint =
        peers.length > 0
          ? ` — install it with \`npm install ${peers.join(" ")}\``
          : "";

      throw new FilesError(
        "Unsupported",
        `the "${provider}" provider needs its SDK${hint}`,
        error
      );
    }

    // The adapter's own missing-required-field error is the most accurate
    // message — wrap it with the provider's `notes` hint so OAuth-only
    // providers don't leave the user guessing where to plug credentials in.
    // The adapter's error rides along as `cause`, as with every FilesError.
    if (entry.notes && error instanceof Error) {
      throw new FilesError(
        error instanceof FilesError ? error.code : "Provider",
        `${error.message}\n  hint: ${entry.notes}`,
        error
      );
    }

    throw error;
  }
};

export const describeProvider = (opts: GlobalCliOptions): string =>
  pickProvider(opts).name;
