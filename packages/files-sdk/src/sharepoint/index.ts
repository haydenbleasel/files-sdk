import { Client } from "@microsoft/microsoft-graph-client";

import type {
  Adapter,
  Body,
  DownloadOptions,
  ListOptions,
  ListResult,
  OffsetResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  SignUploadOptions,
  SignedUpload,
  UploadOptions,
  UploadResult,
  UrlOptions,
} from "../index.js";
import { noteOneFolderListing } from "../internal/capabilities.js";
import { readEnv } from "../internal/env.js";
import { FilesError } from "../internal/errors.js";
import { isString } from "../internal/is.js";
import {
  buildAuthProvider,
  mapGraphError,
  onedrive,
} from "../onedrive/index.js";
import type {
  OneDriveAdapter,
  OneDriveAdapterOptions,
} from "../onedrive/index.js";

export interface SharePointAdapterOptions {
  /**
   * Direct SharePoint site ID (`<host>,<id1>,<id2>` triple form from Graph).
   * Mutually exclusive with `siteUrl` / `hostname` / `sitePath`.
   * Falls back to `SHAREPOINT_SITE_ID` when none of those is passed.
   */
  siteId?: string;
  /**
   * SharePoint site URL (e.g. `https://contoso.sharepoint.com/sites/marketing`).
   * Resolved to a site ID on first call via Graph
   * `/sites/{hostname}:{path}`. Falls back to `SHAREPOINT_SITE_URL` when no
   * `siteId` / `hostname` / `sitePath` is passed.
   */
  siteUrl?: string;
  /**
   * SharePoint hostname (e.g. `contoso.sharepoint.com`). Combine with
   * `sitePath`. Falls back to `SHAREPOINT_HOSTNAME`.
   */
  hostname?: string;
  /**
   * Site path on the hostname (e.g. `/sites/marketing`). Used with
   * `hostname`. Defaults to the tenant root when omitted.
   */
  sitePath?: string;
  /**
   * Name of the SharePoint document library to target (e.g. `Documents`,
   * `Reports`). Resolved to a drive ID on first call. Omit to use the
   * site's default library. Falls back to `SHAREPOINT_DOCUMENT_LIBRARY`.
   */
  documentLibrary?: string;
  /**
   * Explicit drive ID. Skips both site and library resolution entirely.
   * Falls back to `SHAREPOINT_DRIVE_ID` when no site option or
   * `documentLibrary` is passed.
   */
  driveId?: string;
  /**
   * App-only (client credentials) auth. Same shape as `onedrive()`. Falls
   * back to `SHAREPOINT_TENANT_ID` + `SHAREPOINT_CLIENT_ID` +
   * `SHAREPOINT_CLIENT_SECRET`, then to the `ONEDRIVE_*` equivalents.
   */
  clientCredentials?: OneDriveAdapterOptions["clientCredentials"];
  /**
   * Delegated OAuth refresh-token auth. Same shape as `onedrive()`.
   */
  oauth?: OneDriveAdapterOptions["oauth"];
  /**
   * Static or dynamic access token. Same shape as `onedrive()`. Falls back
   * to `SHAREPOINT_ACCESS_TOKEN` then `ONEDRIVE_ACCESS_TOKEN`.
   */
  accessToken?: OneDriveAdapterOptions["accessToken"];
  /**
   * Pre-built `@microsoft/microsoft-graph-client` `Client`. Same escape
   * hatch as `onedrive()`.
   */
  client?: Client;
  /**
   * Logical "bucket root" — virtual keys live under this folder path within
   * the document library. Must already exist on the drive. Defaults to the
   * drive root.
   */
  rootFolderPath?: string;
  /**
   * Mint an anonymous-view sharing link on every upload and return it from
   * `url()`. Defaults to `false` — `url()` throws when off. Subject to
   * tenant link-sharing policy.
   */
  publicByDefault?: boolean;
  /**
   * Maximum time (ms) to wait for a copy operation. Same semantics as
   * `onedrive()`.
   */
  copyTimeoutMs?: number;
}

export type SharePointAdapter = Adapter<Client> & {
  readonly rootFolderPath: string;
};

interface GraphSite {
  id?: string;
}

interface GraphDrive {
  id?: string;
  name?: string;
}

interface GraphDriveList {
  value?: GraphDrive[];
}

const parseSiteUrl = (url: string) => {
  let parsed: URL;

  try {
    parsed = new URL(url);
  } catch {
    throw new FilesError(
      "Invalid",
      `sharepoint: siteUrl "${url}" is not a valid URL.`
    );
  }

  return {
    hostname: parsed.host,
    sitePath: parsed.pathname.replace(/^\/+/u, ""),
  };
};

const envCredentials = ():
  | { tenantId: string; clientId: string; clientSecret: string }
  | undefined => {
  const tenantId =
    readEnv("SHAREPOINT_TENANT_ID") ?? readEnv("ONEDRIVE_TENANT_ID");

  const clientId =
    readEnv("SHAREPOINT_CLIENT_ID") ?? readEnv("ONEDRIVE_CLIENT_ID");

  const clientSecret =
    readEnv("SHAREPOINT_CLIENT_SECRET") ?? readEnv("ONEDRIVE_CLIENT_SECRET");

  if (tenantId && clientId && clientSecret) {
    return { clientId, clientSecret, tenantId };
  }

  return undefined;
};

const buildOneDriveAuthOptions = (
  opts: SharePointAdapterOptions
): Pick<
  OneDriveAdapterOptions,
  "clientCredentials" | "oauth" | "accessToken" | "client"
> => {
  if (opts.client) {
    return { client: opts.client };
  }

  if (opts.clientCredentials) {
    return { clientCredentials: opts.clientCredentials };
  }

  if (opts.oauth) {
    return { oauth: opts.oauth };
  }

  if (opts.accessToken !== undefined) {
    return { accessToken: opts.accessToken };
  }

  const envToken =
    readEnv("SHAREPOINT_ACCESS_TOKEN") ?? readEnv("ONEDRIVE_ACCESS_TOKEN");

  if (envToken) {
    return { accessToken: envToken };
  }

  const envCreds = envCredentials();

  if (envCreds) {
    return { clientCredentials: envCreds };
  }

  throw new FilesError(
    "Invalid",
    "sharepoint: missing auth. Pass `clientCredentials`, `oauth`, `accessToken`, or `client`. Env fallbacks: SHAREPOINT_ACCESS_TOKEN, or SHAREPOINT_TENANT_ID + SHAREPOINT_CLIENT_ID + SHAREPOINT_CLIENT_SECRET (or the ONEDRIVE_ equivalents)."
  );
};

// `buildOneDriveAuthOptions` returns exactly one truthy auth shape (or
// throws), and `buildAuthProvider` builds a provider for every shape but a
// pre-built `client`. Were that ever not so, the Graph client refuses to
// construct without a provider rather than sending unauthenticated requests.
const buildResolverClient = (
  authOpts: ReturnType<typeof buildOneDriveAuthOptions>
): Client =>
  authOpts.client ??
  Client.initWithMiddleware({ authProvider: buildAuthProvider(authOpts) });

const isSet = (value: string | undefined): value is string =>
  isString(value) && value.length > 0;

// Whether an option picks the site. An explicit site selector wins outright:
// the SHAREPOINT_SITE_ID / SHAREPOINT_SITE_URL env targets are only read when
// no option names one, so they can't silently redirect an explicit `siteUrl`
// or `hostname` (SHAREPOINT_HOSTNAME may still pair with an explicit
// `sitePath`).
const namesSite = (opts: SharePointAdapterOptions): boolean =>
  [opts.siteId, opts.siteUrl, opts.hostname, opts.sitePath].some(isSet);

const resolveSiteId = async (
  client: Client,
  opts: SharePointAdapterOptions
): Promise<string> => {
  const readSiteEnv = (name: string): string | undefined =>
    namesSite(opts) ? undefined : readEnv(name);

  const explicit = opts.siteId ?? readSiteEnv("SHAREPOINT_SITE_ID");

  if (explicit) {
    return explicit;
  }

  const url = opts.siteUrl ?? readSiteEnv("SHAREPOINT_SITE_URL");
  let hostname = opts.hostname ?? readEnv("SHAREPOINT_HOSTNAME");
  let { sitePath } = opts;

  if (url) {
    const parsed = parseSiteUrl(url);
    ({ hostname } = parsed);
    ({ sitePath } = parsed);
  }

  if (!hostname) {
    throw new FilesError(
      "Invalid",
      "sharepoint: site selection required. Pass `siteId`, `siteUrl`, or `hostname` (with optional `sitePath`)."
    );
  }

  const path = sitePath
    ? `/sites/${hostname}:/${sitePath.replace(/^\/+/u, "")}`
    : `/sites/${hostname}`;

  // SAFETY: the Graph client types every parsed response as `any`; `GET
  // /sites/{host}:{path}` returns a `site` resource, whose `id` we still
  // check below before trusting it.
  const site = (await client.api(path).get()) as GraphSite;

  if (!site.id) {
    const sitePathSuffix = sitePath ? `/${sitePath}` : "";
    throw new FilesError(
      "Provider",
      `sharepoint: site lookup for "${hostname}${sitePathSuffix}" returned no id.`
    );
  }

  return site.id;
};

const resolveDriveId = async (
  client: Client,
  siteId: string,
  documentLibrary: string
): Promise<string> => {
  // SAFETY: the Graph client types every parsed response as `any`; `GET
  // /sites/{id}/drives` returns a `value` collection of `drive` resources, and
  // every field read below is optional-guarded.
  const drives = (await client
    .api(`/sites/${siteId}/drives`)
    .get()) as GraphDriveList;

  const match = (drives.value ?? []).find((d) => d.name === documentLibrary);

  if (!match?.id) {
    const available = (drives.value ?? [])
      .flatMap((d) => (d.name ? [d.name] : []))
      .join(", ");

    throw new FilesError(
      "Invalid",
      `sharepoint: document library "${documentLibrary}" not found on site. Available libraries: ${available || "(none)"}`
    );
  }

  return match.id;
};

const relabelError = (cause: unknown) => {
  if (
    cause instanceof FilesError &&
    isString(cause.message) &&
    cause.message.includes("OneDrive error")
  ) {
    // Keep the flags: a relabeled abort, timeout, or deterministic failure
    // must still read as one, or retry and failover would misjudge it.
    return new FilesError(
      cause.code,
      cause.message.replaceAll("OneDrive error", "SharePoint error"),
      cause.cause,
      {
        aborted: cause.aborted,
        permanent: cause.permanent,
        timedOut: cause.timedOut,
      }
    );
  }

  return cause;
};

export const sharepoint = (
  opts: SharePointAdapterOptions = {}
): SharePointAdapter => {
  const authOpts = buildOneDriveAuthOptions(opts);
  const resolverClient = buildResolverClient(authOpts);

  // Memoized resolver — the first method call triggers Graph traffic to
  // resolve siteId/driveId; subsequent calls reuse the result.
  let resolved: Promise<OneDriveAdapter> | undefined;

  const resolve = (): Promise<OneDriveAdapter> => {
    if (resolved) {
      return resolved;
    }

    resolved = (async (): Promise<OneDriveAdapter> => {
      try {
        // SHAREPOINT_DRIVE_ID likewise only stands in when no option picks a
        // site or library — it would otherwise skip resolving them.
        const explicitDriveId =
          opts.driveId ??
          (namesSite(opts) || isSet(opts.documentLibrary)
            ? undefined
            : readEnv("SHAREPOINT_DRIVE_ID"));

        let driveId: string;

        if (explicitDriveId) {
          driveId = explicitDriveId;
        } else {
          const siteId = await resolveSiteId(resolverClient, opts);

          const libraryName =
            opts.documentLibrary ?? readEnv("SHAREPOINT_DOCUMENT_LIBRARY");

          if (libraryName) {
            driveId = await resolveDriveId(resolverClient, siteId, libraryName);
          } else {
            // SAFETY: the Graph client types every parsed response as `any`;
            // `GET /sites/{id}/drive` returns a `drive` resource, whose `id` we
            // check below before trusting it.
            const defaultDrive = (await resolverClient
              .api(`/sites/${siteId}/drive`)
              .get()) as GraphDrive;

            if (!defaultDrive.id) {
              throw new FilesError(
                "Provider",
                `sharepoint: default drive lookup for site "${siteId}" returned no id.`
              );
            }

            driveId = defaultDrive.id;
          }
        }

        return onedrive({
          client: resolverClient,
          driveId,
          ...(opts.rootFolderPath && { rootFolderPath: opts.rootFolderPath }),
          ...(opts.publicByDefault !== undefined && {
            publicByDefault: opts.publicByDefault,
          }),
          ...(opts.copyTimeoutMs !== undefined && {
            copyTimeoutMs: opts.copyTimeoutMs,
          }),
        });
      } catch (error) {
        // Don't cache failures — let a subsequent call re-attempt resolution.
        // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined clears the memoized promise so the next call re-resolves; null would be a cached (falsy) value
        resolved = undefined;
        // Site/drive lookups are raw Graph calls: classify their failures
        // (401/403 → Unauthorized, 404 → NotFound) like every other Graph
        // error, so auth and missing-site errors aren't retried as Provider.
        throw mapGraphError(error);
      }
    })();

    return resolved;
  };

  const call = async <T>(
    fn: (inner: OneDriveAdapter) => Promise<T>
  ): Promise<T> => {
    try {
      const inner = await resolve();

      return await fn(inner);
    } catch (error) {
      throw relabelError(error);
    }
  };

  // Resumable uploads go through the inner adapter's Graph upload-session
  // driver. The driver contract is synchronous to construct (and `adopt()` is
  // sync), but the inner adapter only exists after site/drive resolution — so
  // build the real driver lazily on the first async call and replay a pending
  // `adopt()` onto it. `partSize` is only read by the orchestrator after
  // `begin()`/`probe()` settle, by which point the driver is resolved.
  const resumableUpload = (
    key: string,
    driverOpts: ResumableDriverOptions
  ): OffsetResumableDriver => {
    let adopted: ResumableUploadSession | undefined;
    let resolvedDriver: OffsetResumableDriver | undefined;
    let pending: Promise<OffsetResumableDriver> | undefined;

    const create = async (): Promise<OffsetResumableDriver> => {
      const inner = await resolve();
      const created = inner.resumableUpload(key, driverOpts);

      if (adopted) {
        created.adopt(adopted);
      }

      resolvedDriver = created;

      return created;
    };

    const driver = (): Promise<OffsetResumableDriver> => {
      pending ??= create();

      return pending;
    };

    const withDriver = <T>(
      fn: (inner: OffsetResumableDriver) => Promise<T>
    ): Promise<T> =>
      call(async () => {
        const inner = await driver();

        return await fn(inner);
      });

    return {
      adopt(session) {
        adopted = session;
      },
      begin: (meta) => withDriver((inner) => inner.begin(meta)),
      complete: (parts) => withDriver((inner) => inner.complete(parts)),
      discard: () => withDriver((inner) => inner.discard()),
      mode: "offset",
      get partSize(): number {
        // Reading it before begin()/probe() is a caller bug, not a provider
        // failure.
        if (!resolvedDriver) {
          throw new FilesError(
            "Invalid",
            "sharepoint: upload session not started."
          );
        }

        return resolvedDriver.partSize;
      },
      probe: () => withDriver((inner) => inner.probe()),
      uploadAt: (chunk) => withDriver((inner) => inner.uploadAt(chunk)),
    };
  };

  return noteOneFolderListing({
    // Hand-mirrors the inner onedrive adapter's declaration: that adapter is
    // only built once the site's drive is resolved, so it can't be read here.
    capabilities: {
      // Delegates to the inner onedrive adapter, which returns folder common
      // prefixes for a "/" delimiter; listOpts (incl. delimiter) is forwarded.
      delimiter: "slash",
      // The inner adapter returns the item's anonymous (permanent) share link
      // under `publicByDefault`, which is forwarded to it.
      publicUrl: opts.publicByDefault ?? false,
      // Delegates to the inner onedrive adapter, which honors Range on Graph's
      // /content endpoint; downloadOpts (incl. range) is forwarded above.
      rangeRead: true,
      // Delegates to the inner onedrive adapter's server-side Graph `/copy`.
      serverSideCopy: true,
      // Delegates to the inner onedrive adapter's Graph upload session, which
      // binds neither a size limit nor a Content-Type.
      signedUpload: { contentType: false, maxSize: false, supported: true },
      // Delegates to the inner onedrive adapter — same Graph limitation: no
      // signed-URL primitive, so `url()` needs `publicByDefault`.
      signedUrl: { supported: false },
    },
    copy: (from: string, to: string) => call((inner) => inner.copy(from, to)),
    delete: (key: string) => call((inner) => inner.delete(key)),
    download: (key: string, downloadOpts?: DownloadOptions) =>
      call((inner) => inner.download(key, downloadOpts)),
    exists: (key: string) => call((inner) => inner.exists(key)),
    head: (key: string) => call((inner) => inner.head(key)),
    list: (listOpts?: ListOptions): Promise<ListResult> =>
      call((inner) => inner.list(listOpts)),
    name: "sharepoint",
    raw: resolverClient,
    resumableUpload,
    get rootFolderPath(): string {
      // The inner adapter normalizes the path; surface it once resolution
      // has happened. Before resolution, fall back to the raw input.
      return opts.rootFolderPath?.replaceAll(/^\/+|(?<!\/)\/+$/gu, "") ?? "";
    },
    signedUploadUrl: (
      key: string,
      signOpts: SignUploadOptions
    ): Promise<SignedUpload> =>
      call((inner) => inner.signedUploadUrl(key, signOpts)),
    upload: (
      key: string,
      body: Body,
      uploadOpts?: UploadOptions
    ): Promise<UploadResult> =>
      call((inner) => inner.upload(key, body, uploadOpts)),
    url: (key: string, urlOpts?: UrlOptions) =>
      call((inner) => inner.url(key, urlOpts)),
  });
};
