import type { Adapter } from "../index.js";
import { FilesError } from "../internal/errors.js";

/** Repeated required-flag label, hoisted to satisfy no-duplicate-string. */
const ENDPOINT_FLAG = "--endpoint";

/**
 * One registry entry per provider. Each entry knows how to lazy-import its
 * adapter module and construct an instance from a flat opts blob.
 *
 * Provider-specific env vars are read by the adapter itself (every adapter
 * calls `readEnv` for its own conventions — `AWS_*`, `BLOB_READ_WRITE_TOKEN`,
 * etc.), so the registry only needs to thread the values the CLI captured
 * from flags or `--config-json`.
 */
export interface ProviderRegistration {
  /**
   * The typed flags this provider can't construct without (e.g. `--bucket`,
   * `--region`). Metadata only: nothing in the CLI renders or enforces it —
   * each adapter validates its own options and names the missing one — but
   * it documents the entry and tests pin it against the adapter's contract.
   * Empty when configuration comes from `--config-json` or env vars instead.
   */
  required: readonly string[];
  /**
   * Optional one-line hint appended to the adapter's error when `load()`
   * throws (see `loadFiles`). Use this for providers whose configuration
   * doesn't fit the typed flag set — most commonly the OAuth-token
   * providers, where the only path is `--config-json` (or the adapter's own
   * env vars). `--config-json` is merged shallowly, so nested auth shapes
   * must be passed whole.
   */
  notes?: string;
  /**
   * The adapter signs with `sessionToken` (temporary STS credentials). Unset,
   * the loader refuses `--session-token`: dropping it would send a temporary
   * key pair the provider can only reject.
   */
  sessionToken?: true;
  /** Construct the adapter from a flat opts object. */
  load: (opts: ProviderOpts) => Promise<Adapter>;
}

/**
 * Union of every shortcut flag the CLI surfaces, plus a passthrough
 * `extra` blob populated from `--config-json`. Each provider's `load`
 * picks the fields it knows about and ignores the rest.
 */
export interface ProviderOpts {
  // S3 family + GCS-style buckets
  bucket?: string;
  region?: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  sessionToken?: string;
  publicBaseUrl?: string;
  defaultUrlExpiresIn?: number;

  // Filesystem (root also: FTP, SFTP, WebDAV)
  root?: string;
  urlBaseUrl?: string;

  // Vercel Blob / token-based providers
  token?: string;
  access?: "public" | "private";

  // Azure
  accountName?: string;
  accountKey?: string;
  container?: string;
  connectionString?: string;

  // Netlify Blobs
  siteId?: string;
  storeName?: string;

  // Cloudflare R2
  accountId?: string;

  // Supabase
  url?: string;
  serviceRoleKey?: string;

  // Backblaze B2
  applicationKeyId?: string;
  applicationKey?: string;

  // Google Cloud Storage
  projectId?: string;
  keyFilename?: string;

  // Catch-all for the long tail (`--config-json`). Merged shallowly *under*
  // the typed fields so the typed flags win — gives the user a way to pass any
  // option the adapter accepts without us hand-coding a flag for it. Its shape
  // is only known to the adapter it is handed to.
  extra?: object;
}

/** Drop the `undefined` entries so an unset flag never shadows an adapter default. */
const stripUndefined = <T extends object>(o: T): Partial<T> =>
  // SAFETY: filtering `Object.entries` only removes keys, so the rebuilt object
  // holds a subset of `T`'s own properties with their original values.
  Object.fromEntries(
    Object.entries(o).filter(([, v]) => v !== undefined)
  ) as Partial<T>;

/**
 * Hand runtime-assembled options to an adapter factory. The CLI resolves
 * options from a flat blob (flags + env + --config-json), while adapter
 * factories have strict typed signatures (e.g. some require a non-optional
 * `region`), so the merged bag can't be proven to match statically. Each
 * adapter validates its required fields at construction and throws a
 * FilesError naming the missing option, which is the right place for that
 * error.
 */
const construct = <
  F extends (opts: never) => Adapter | Promise<Adapter>,
  T extends object,
>(
  factory: F,
  typed: T,
  extra: ProviderOpts["extra"]
): Adapter | Promise<Adapter> => {
  const opts = { ...extra, ...stripUndefined(typed) };

  // SAFETY: see above — the factory's option type is only checkable at
  // runtime, and every factory does exactly that check itself.
  return factory(opts as Parameters<F>[0]);
};

const s3Credentials = (opts: ProviderOpts) =>
  opts.accessKeyId && opts.secretAccessKey
    ? {
        accessKeyId: opts.accessKeyId,
        secretAccessKey: opts.secretAccessKey,
        sessionToken: opts.sessionToken,
      }
    : undefined;

/**
 * Refuse half a key pair on `s3`. Its adapter only takes a whole one, so the
 * half would be dropped and the call signed with whatever the AWS credential
 * chain finds: another identity than the one asked for. (The other S3-family
 * adapters read each half on its own and fill the rest from their env vars.)
 * `credentials` in `--config-json` are a whole pair of their own.
 */
const assertWholeKeyPair = (opts: ProviderOpts): void => {
  if (
    Boolean(opts.accessKeyId) !== Boolean(opts.secretAccessKey) &&
    !(opts.extra && "credentials" in opts.extra)
  ) {
    throw new FilesError(
      "Invalid",
      "s3: pass both --access-key-id and --secret-access-key, or neither to use the AWS credential chain"
    );
  }
};

const s3LikeOpts = (opts: ProviderOpts) => ({
  // The s3() adapter reads credentials as a nested object; every other
  // S3-compatible wrapper (akamai, vultr, wasabi, …) reads flat
  // accessKeyId/secretAccessKey and rewraps them internally. Thread both
  // forms so the CLI's --access-key-id flag works against any wrapper.
  accessKeyId: opts.accessKeyId,
  bucket: opts.bucket,
  credentials: s3Credentials(opts),
  defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
  endpoint: opts.endpoint,
  forcePathStyle: opts.forcePathStyle,
  publicBaseUrl: opts.publicBaseUrl,
  region: opts.region,
  secretAccessKey: opts.secretAccessKey,
  sessionToken: opts.sessionToken,
});

/** Provider slug → registration. Looked up by the runtime `--provider` string. */
export interface ProviderRegistry {
  [name: string]: ProviderRegistration;
}

export const PROVIDERS: ProviderRegistry = {
  akamai: {
    load: async (opts) => {
      const { akamai } = await import("../akamai/index.js");

      return construct(akamai, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  alibaba: {
    load: async (opts) => {
      const { alibaba } = await import("../alibaba/index.js");

      return construct(alibaba, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  appwrite: {
    load: async (opts) => {
      const { appwrite } = await import("../appwrite/index.js");

      return construct(appwrite, {}, opts.extra);
    },
    notes:
      'configure via --config-json, e.g. {"bucket":"<bucketId>","projectId":"<id>","key":"<apiKey>","endpoint":"https://cloud.appwrite.io/v1"}; projectId, key, and endpoint fall back to APPWRITE_* env vars, bucket does not',
    required: [],
  },
  archil: {
    load: async (opts) => {
      const { archil } = await import("../archil/index.js");

      return construct(archil, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  azure: {
    load: async (opts) => {
      const { azure } = await import("../azure/index.js");

      return construct(
        azure,
        {
          accountKey: opts.accountKey,
          accountName: opts.accountName,
          connectionString: opts.connectionString,
          container: opts.container,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          endpoint: opts.endpoint,
          publicBaseUrl: opts.publicBaseUrl,
        },
        opts.extra
      );
    },
    required: ["--container"],
  },
  "backblaze-b2": {
    load: async (opts) => {
      const { backblazeB2 } = await import("../backblaze-b2/index.js");

      // The adapter reads flat accessKeyId/secretAccessKey; the CLI's native
      // --application-key-id/--application-key flags are the same values
      // under B2's names, so thread them through as a fallback.
      return construct(
        backblazeB2,
        {
          accessKeyId: opts.accessKeyId ?? opts.applicationKeyId,
          bucket: opts.bucket,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          endpoint: opts.endpoint,
          forcePathStyle: opts.forcePathStyle,
          publicBaseUrl: opts.publicBaseUrl,
          region: opts.region,
          secretAccessKey: opts.secretAccessKey ?? opts.applicationKey,
        },
        opts.extra
      );
    },
    required: ["--bucket", "--region"],
  },
  box: {
    load: async (opts) => {
      const { box } = await import("../box/index.js");

      return construct(
        box,
        {
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          publicBaseUrl: opts.publicBaseUrl,
        },
        opts.extra
      );
    },
    notes:
      'OAuth-based — configure via --config-json with one auth shape: {"oauth":{"clientId":"…","clientSecret":"…","refreshToken":"…"}}, {"ccg":{"clientId":"…","clientSecret":"…","enterpriseId":"…"}}, {"jwt":{"configFilePath":"…"}}, or {"developerToken":"…"} (plus optional "rootFolderId"); BOX_DEVELOPER_TOKEN is the only env fallback',
    required: [],
  },
  "bunny-storage": {
    load: async (opts) => {
      const { bunnyStorage } = await import("../bunny-storage/index.js");

      return construct(
        bunnyStorage,
        { publicBaseUrl: opts.publicBaseUrl },
        opts.extra
      );
    },
    notes:
      "configure via --config-json (zone, accessKey, region) or BUNNY_STORAGE_* env vars (STORAGE_* as aliases); url() needs --public-base-url (a Pull Zone or CDN origin)",
    required: [],
  },
  cloudinary: {
    load: async (opts) => {
      const { cloudinaryAdapter } = await import("../cloudinary/index.js");

      return construct(cloudinaryAdapter, {}, opts.extra);
    },
    notes:
      "configure via --config-json (cloudName, apiKey, apiSecret) or CLOUDINARY_URL env var",
    required: [],
  },
  coreweave: {
    load: async (opts) => {
      const { coreweave } = await import("../coreweave/index.js");

      return construct(coreweave, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  "digitalocean-spaces": {
    load: async (opts) => {
      const { digitaloceanSpaces } =
        await import("../digitalocean-spaces/index.js");

      return construct(digitaloceanSpaces, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  dropbox: {
    load: async (opts) => {
      const { dropbox } = await import("../dropbox/index.js");

      return construct(
        dropbox,
        {
          accessToken: opts.token,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          publicBaseUrl: opts.publicBaseUrl,
        },
        opts.extra
      );
    },
    notes:
      "OAuth-based — pass --token <accessToken>, or use --config-json for refresh-token flows / DROPBOX_ACCESS_TOKEN env var",
    required: [],
  },
  exoscale: {
    load: async (opts) => {
      const { exoscale } = await import("../exoscale/index.js");

      return construct(exoscale, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  filebase: {
    load: async (opts) => {
      const { filebase } = await import("../filebase/index.js");

      return construct(filebase, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket"],
  },
  "firebase-storage": {
    load: async (opts) => {
      const { firebaseStorage } = await import("../firebase-storage/index.js");

      return construct(
        firebaseStorage,
        {
          bucket: opts.bucket,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          projectId: opts.projectId,
          publicBaseUrl: opts.publicBaseUrl,
          serviceAccountPath: opts.keyFilename,
        },
        opts.extra
      );
    },
    notes:
      "Service-account credentials — pass --key-filename for a JSON file, or use --config-json for inline credentials / FIREBASE_* env vars",
    required: [],
  },
  fs: {
    load: async (opts) => {
      const { fs } = await import("../fs/index.js");

      return construct(
        fs,
        {
          root: opts.root,
          urlBaseUrl: opts.urlBaseUrl,
        },
        opts.extra
      );
    },
    required: ["--root"],
  },
  ftp: {
    load: async (opts) => {
      const { ftp } = await import("../ftp/index.js");

      return construct(
        ftp,
        { publicBaseUrl: opts.publicBaseUrl, root: opts.root },
        opts.extra
      );
    },
    notes:
      "connection via --config-json (host, port, user, password, secure, root) or FTP_* env vars",
    required: [],
  },
  garage: {
    load: async (opts) => {
      const { garage } = await import("../garage/index.js");

      return construct(garage, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
  },
  gcs: {
    load: async (opts) => {
      const { gcs } = await import("../gcs/index.js");

      return construct(
        gcs,
        {
          bucket: opts.bucket,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          keyFilename: opts.keyFilename,
          projectId: opts.projectId,
          publicBaseUrl: opts.publicBaseUrl,
        },
        opts.extra
      );
    },
    required: ["--bucket"],
  },
  "google-drive": {
    load: async (opts) => {
      const { googleDrive } = await import("../google-drive/index.js");

      return construct(googleDrive, {}, opts.extra);
    },
    notes:
      'OAuth-based — configure via --config-json, e.g. {"oauth":{"clientId":"…","clientSecret":"…","refreshToken":"…"},"rootFolderId":"…"} or a service account via {"keyFilename":"…"}; GOOGLE_DRIVE_CLIENT_EMAIL + GOOGLE_DRIVE_PRIVATE_KEY or GOOGLE_DRIVE_KEY_FILE also work',
    required: [],
  },
  hetzner: {
    load: async (opts) => {
      const { hetzner } = await import("../hetzner/index.js");

      return construct(hetzner, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  "ibm-cos": {
    load: async (opts) => {
      const { ibmCos } = await import("../ibm-cos/index.js");

      return construct(ibmCos, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  "idrive-e2": {
    load: async (opts) => {
      const { idriveE2 } = await import("../idrive-e2/index.js");

      return construct(idriveE2, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
  },
  minio: {
    load: async (opts) => {
      const { minio } = await import("../minio/index.js");

      return construct(minio, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
  },
  nebius: {
    load: async (opts) => {
      const { nebius } = await import("../nebius/index.js");

      return construct(nebius, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  neon: {
    load: async (opts) => {
      const { neon } = await import("../neon/index.js");

      return construct(neon, s3LikeOpts(opts), opts.extra);
    },
    notes:
      "endpoint comes from AWS_ENDPOINT_URL_S3 (injected by `neon dev` / `neon env pull`) or pass --endpoint; credentials resolve from the AWS_* env vars Neon injects",
    required: ["--bucket"],
  },
  "netlify-blobs": {
    load: async (opts) => {
      const { netlifyBlobs } = await import("../netlify-blobs/index.js");

      return construct(
        netlifyBlobs,
        {
          name: opts.storeName,
          siteID: opts.siteId,
          token: opts.token,
        },
        opts.extra
      );
    },
    required: ["--store-name"],
  },
  onedrive: {
    load: async (opts) => {
      const { onedrive } = await import("../onedrive/index.js");

      return construct(onedrive, {}, opts.extra);
    },
    notes:
      'OAuth-based — configure via --config-json, e.g. {"clientCredentials":{"tenantId":"…","clientId":"…","clientSecret":"…"},"driveId":"…"} (app-only auth also needs driveId, siteId, or userId), {"oauth":{"clientId":"…","clientSecret":"…","refreshToken":"…"}}, or {"accessToken":"…"}; or ONEDRIVE_* env vars',
    required: [],
  },
  "oracle-cloud": {
    load: async (opts) => {
      const { oracleCloud } = await import("../oracle-cloud/index.js");

      return construct(oracleCloud, s3LikeOpts(opts), opts.extra);
    },
    notes:
      'pass the tenancy\'s Object Storage namespace via --config-json \'{"namespace":"<namespace>"}\' (find it with `oci os ns get`); the endpoint is derived from namespace + --region',
    required: ["--bucket", "--region"],
  },
  ovhcloud: {
    load: async (opts) => {
      const { ovhcloud } = await import("../ovhcloud/index.js");

      return construct(ovhcloud, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  pocketbase: {
    load: async (opts) => {
      const { pocketbase } = await import("../pocketbase/index.js");

      return construct(
        pocketbase,
        {
          publicBaseUrl: opts.publicBaseUrl,
          url: opts.url,
        },
        opts.extra
      );
    },
    notes:
      "configure via --config-json (collection, adminEmail, adminPassword, authToken, keyField, fileField) or POCKETBASE_* env vars; --url sets the backend URL",
    required: [],
  },
  r2: {
    load: async (opts) => {
      const { r2 } = await import("../r2/index.js");

      return construct(
        r2,
        {
          accessKeyId: opts.accessKeyId,
          accountId: opts.accountId,
          bucket: opts.bucket,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          // An explicit endpoint stands in for accountId (jurisdiction
          // buckets, MinIO/LocalStack stand-ins).
          endpoint: opts.endpoint,
          publicBaseUrl: opts.publicBaseUrl,
          secretAccessKey: opts.secretAccessKey,
        },
        opts.extra
      );
    },
    required: ["--bucket"],
  },
  railway: {
    load: async (opts) => {
      const { railway } = await import("../railway/index.js");

      return construct(railway, s3LikeOpts(opts), opts.extra);
    },
    notes:
      "bucket, endpoint, and credentials come from the AWS_* variables `railway bucket credentials` prints, or pass --bucket and --access-key-id/--secret-access-key",
    required: [],
  },
  rustfs: {
    load: async (opts) => {
      const { rustfs } = await import("../rustfs/index.js");

      return construct(rustfs, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
  },
  s3: {
    load: async (opts) => {
      assertWholeKeyPair(opts);
      const { s3 } = await import("../s3/index.js");

      return construct(s3, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket"],
    sessionToken: true,
  },
  "s3-fetch": {
    load: async (opts) => {
      const { s3Fetch } = await import("../s3-fetch/index.js");

      return construct(s3Fetch, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
    sessionToken: true,
  },
  scaleway: {
    load: async (opts) => {
      const { scaleway } = await import("../scaleway/index.js");

      return construct(scaleway, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  seaweedfs: {
    load: async (opts) => {
      const { seaweedfs } = await import("../seaweedfs/index.js");

      return construct(seaweedfs, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", ENDPOINT_FLAG],
  },
  sftp: {
    load: async (opts) => {
      const { sftp } = await import("../sftp/index.js");

      return construct(
        sftp,
        { publicBaseUrl: opts.publicBaseUrl, root: opts.root },
        opts.extra
      );
    },
    notes:
      "connection via --config-json (host, hostFingerprint, port, username, password, privateKey, root) or SFTP_* env vars",
    required: [],
  },
  sharepoint: {
    load: async (opts) => {
      const { sharepoint } = await import("../sharepoint/index.js");

      return construct(sharepoint, {}, opts.extra);
    },
    notes:
      'OAuth-based — configure via --config-json, e.g. {"clientCredentials":{"tenantId":"…","clientId":"…","clientSecret":"…"},"siteUrl":"https://contoso.sharepoint.com/sites/marketing"} (or siteId / hostname / driveId, plus optional documentLibrary), {"oauth":{…}}, or {"accessToken":"…"}; or SHAREPOINT_* env vars (ONEDRIVE_* credentials as fallback)',
    required: [],
  },
  storj: {
    load: async (opts) => {
      const { storj } = await import("../storj/index.js");

      return construct(storj, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket"],
  },
  supabase: {
    load: async (opts) => {
      const { supabase } = await import("../supabase/index.js");

      return construct(
        supabase,
        {
          bucket: opts.bucket,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          key: opts.serviceRoleKey,
          publicBaseUrl: opts.publicBaseUrl,
          url: opts.url,
        },
        opts.extra
      );
    },
    required: ["--bucket"],
  },
  tencent: {
    load: async (opts) => {
      const { tencent } = await import("../tencent/index.js");

      return construct(tencent, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  tigris: {
    load: async (opts) => {
      const { tigris } = await import("../tigris/index.js");

      return construct(tigris, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket"],
  },
  uploadthing: {
    load: async (opts) => {
      const { uploadthing } = await import("../uploadthing/index.js");

      return construct(
        uploadthing,
        { defaultUrlExpiresIn: opts.defaultUrlExpiresIn, token: opts.token },
        opts.extra
      );
    },
    notes: "pass --token <uploadthingToken> or set UPLOADTHING_TOKEN",
    required: [],
  },
  "vercel-blob": {
    load: async (opts) => {
      const { vercelBlob } = await import("../vercel-blob/index.js");

      return construct(
        vercelBlob,
        {
          access: opts.access,
          defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
          token: opts.token,
        },
        opts.extra
      );
    },
    required: [],
  },
  vultr: {
    load: async (opts) => {
      const { vultr } = await import("../vultr/index.js");

      return construct(vultr, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  wasabi: {
    load: async (opts) => {
      const { wasabi } = await import("../wasabi/index.js");

      return construct(wasabi, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket", "--region"],
  },
  webdav: {
    load: async (opts) => {
      const { webdav } = await import("../webdav/index.js");

      return construct(
        webdav,
        { publicBaseUrl: opts.publicBaseUrl, root: opts.root },
        opts.extra
      );
    },
    notes:
      "connection via --config-json (baseUrl, username, password, authType, root) or WEBDAV_* env vars",
    required: [],
  },
  yandex: {
    load: async (opts) => {
      const { yandex } = await import("../yandex/index.js");

      return construct(yandex, s3LikeOpts(opts), opts.extra);
    },
    required: ["--bucket"],
  },
};

/**
 * Providers in the `files-sdk/providers` catalog that the CLI deliberately
 * does not surface. `bun-s3` is Bun-only; the CLI runs under Node, where
 * `Bun.S3Client` doesn't exist — Node users reach for the `s3` provider
 * instead. `convex` is constructed from a live in-function context
 * (`ctx.storage`) that only exists inside a running Convex function, so it
 * can't be built from CLI config/env. `memory` is process-local and
 * non-persistent — each `files` invocation is a fresh process with an empty
 * store, so a CLI command could only ever see what it just wrote in the same
 * run, which is useless. The `providers.test.ts` drift guard treats these as
 * the only allowed gaps between the catalog and this registry.
 */
export const CLI_EXCLUDED_PROVIDERS = new Set(["bun-s3", "convex", "memory"]);

export const PROVIDER_NAMES = Object.keys(PROVIDERS).toSorted();
