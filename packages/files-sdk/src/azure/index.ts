import { Buffer } from "node:buffer";
import type { Readable } from "node:stream";

import type { TokenCredential } from "@azure/core-auth";
import {
  BlobBatch,
  BlobSASPermissions,
  BlobServiceClient,
  generateBlobSASQueryParameters,
  SASProtocol,
  StorageSharedKeyCredential,
} from "@azure/storage-blob";
import type {
  BlobBatchClient,
  BlobBatchSubmitBatchResponse,
  BlobClient,
  BlockBlobClient,
  BlockBlobParallelUploadOptions,
  ContainerListBlobFlatSegmentResponse,
  ContainerListBlobHierarchySegmentResponse,
  HttpAuthorization,
  UserDelegationKey,
} from "@azure/storage-blob";

import type {
  Adapter,
  AdapterDeleteManyOptions,
  BulkError,
  DeleteManyResult,
  FileInfo,
  ListResult,
  PartMeta,
  PartsResumableDriver,
  ResumableDriverOptions,
  ResumableUploadSession,
  SignedUpload,
  UploadResult,
} from "../index.js";
import {
  DEFAULT_CONTENT_TYPE,
  DEFAULT_URL_EXPIRES_IN,
  deleteManyWithFallback,
  hasDotSegment,
  joinPublicUrl,
  makeErrorMapper,
  normalizeBody,
  resolveUrlStrategy,
  stripEtag,
} from "../internal/core.js";
import { defineAdapter } from "../internal/define-adapter.js";
import { readEnv } from "../internal/env.js";
import { FilesError } from "../internal/errors.js";
import { isObject, isString } from "../internal/is.js";
import {
  holdErrors,
  toNodeReadable,
  toWebStream,
  uint8ToBuffer,
} from "../internal/node-stream.js";
import { sleep, throwIfAborted } from "../internal/retry.js";
import { createStoredFile } from "../internal/stored-file.js";
import { assertHostSafe } from "../s3/shared.js";

export interface AzureAdapterOptions {
  /**
   * Azure container name. Surfaced as `bucket` on the returned adapter for
   * cross-adapter API consistency (S3/R2/GCS/MinIO all expose `bucket`).
   * Azure's own term is "container".
   */
  container: string;
  /**
   * Full connection string (`DefaultEndpointsProtocol=...;AccountName=...;
   * AccountKey=...;EndpointSuffix=core.windows.net`). Highest precedence.
   * Falls back to `AZURE_STORAGE_CONNECTION_STRING`, but only when none of
   * `connectionString`, `accountKey`, `credential`, or `sasToken` is passed:
   * explicit auth options always beat ambient environment variables. The env
   * connection string is also skipped when it names a different account than
   * an explicit `accountName`.
   *
   * The adapter parses out `AccountName` + `AccountKey` so `url()` and
   * `signedUploadUrl()` can mint new SAS without a separate credential.
   */
  connectionString?: string;
  /**
   * Storage account name (e.g. `mystorageaccount`). Used with `accountKey`,
   * `sasToken`, or anonymously. Falls back to `AZURE_STORAGE_ACCOUNT_NAME`,
   * then `AZURE_STORAGE_ACCOUNT` (the Azure CLI uses both at different times).
   */
  accountName?: string;
  /**
   * Shared-key (account key). Required to sign URLs with shared-key
   * credentials. Falls back to `AZURE_STORAGE_ACCOUNT_KEY`, then
   * `AZURE_STORAGE_KEY`, when no explicit auth option is passed — and not
   * when `AZURE_STORAGE_ACCOUNT_NAME` (or `AZURE_STORAGE_ACCOUNT`) names a
   * different account than an explicit `accountName`.
   */
  accountKey?: string;
  /**
   * Microsoft Entra credential used for Azure AD / Managed Identity workloads.
   * When supplied without a shared key, reads/writes/listing use token-based
   * auth and `url()` / `signedUploadUrl()` mint User Delegation SAS URLs.
   * A User Delegation SAS can live at most 7 days (the lifetime of the
   * delegation key that signs it): a longer `expiresIn` throws, and
   * `signedUrl.maxExpiresIn` / `signedUpload.maxExpiresIn` report the cap.
   *
   * The principal must be allowed to access blob data and call
   * `Microsoft.Storage/storageAccounts/blobServices/generateUserDelegationKey/action`
   * (for example via Storage Blob Delegator at the account scope).
   */
  credential?: TokenCredential;
  /**
   * Controls whether `credential`-backed adapters mint User Delegation SAS
   * URLs. Defaults to true when `credential` is supplied. Set false only when
   * you want token-authenticated SDK operations but no signed URL support;
   * `copy()` then authorizes its source with the credential's bearer token.
   */
  useUserDelegationSas?: boolean;
  /**
   * Pre-issued SAS token (with or without leading `?`). When set without
   * `accountKey`, `url()` and `signedUploadUrl()` cannot mint new SAS — they
   * throw an `Unsupported` error. Reading/writing/listing still works as long as
   * the SAS has the relevant permissions. Falls back to
   * `AZURE_STORAGE_SAS_TOKEN` when no explicit auth option is passed, with the
   * same account-name pairing as `accountKey`.
   */
  sasToken?: string;
  /**
   * Override the service endpoint host. Defaults to
   * `https://${accountName}.blob.core.windows.net`. Used for Azurite
   * (`http://127.0.0.1:10000/devstoreaccount1`) or sovereign clouds
   * (`*.blob.core.usgovcloudapi.net`, `*.blob.core.chinacloudapi.cn`). Also
   * wins over a connection string's endpoint when that connection string
   * carries an account key or SAS.
   */
  endpoint?: string;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing — appropriate for a public
   * container (`Blob` or `Container` access level) or a CDN
   * (`*.azureedge.net`) in front of the account. Passing `expiresIn` or
   * `responseContentDisposition` still mints a SAS.
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the SAS read URLs returned by `url()`
   * when `publicBaseUrl` is not set. Defaults to 3600 (1 hour). Per-call
   * `url(key, { expiresIn })` overrides.
   */
  defaultUrlExpiresIn?: number;
}

export type AzureAdapter = Adapter<BlobServiceClient> & {
  readonly bucket: string;
};

const COPY_SOURCE_SAS_SECONDS = 300;

// Copy Blob From URL (`syncCopyFromURL`) only takes a source up to 256 MiB;
// above that the service answers 409 CannotVerifyCopySource and `copy()`
// falls back to the asynchronous Copy Blob (`beginCopyFromURL`).
const SYNC_COPY_MAX_BYTES = 256 * 1024 * 1024;

// Polling cadence for a pending asynchronous copy: start quick (a same-account
// copy usually finishes fast), back off to a ceiling for long copies.
const ASYNC_COPY_POLL_START_MS = 250;
const ASYNC_COPY_POLL_MAX_MS = 5000;

// Azure's Blob Batch API caps a single batch at 256 sub-requests.
const AZURE_BATCH_DELETE_MAX = 256;
const USER_DELEGATION_KEY_SLACK_MS = 5 * 60 * 1000;

// How long a freshly minted key stays reusable beyond the SAS it was first
// requested for, so back-to-back url()/signedUploadUrl() calls share one key
// instead of fetching one per URL.
const USER_DELEGATION_KEY_TTL_MS = 60 * 60 * 1000;

// Azure rejects user delegation keys whose lifetime exceeds 7 days, and a
// User Delegation SAS stops working once its key expires — so 7 days is also
// the longest `expiresIn` a user-delegation `url()` can honor.
const USER_DELEGATION_SAS_MAX_SECONDS = 7 * 24 * 60 * 60;
const USER_DELEGATION_KEY_MAX_MS = USER_DELEGATION_SAS_MAX_SECONDS * 1000;

// OAuth scope for Azure Storage data-plane tokens (the SDK's default audience).
const STORAGE_OAUTH_SCOPE = "https://storage.azure.com/.default";

const AZURE_NOT_FOUND_CODES: ReadonlySet<string> = new Set([
  "BlobNotFound",
  "ContainerNotFound",
  "ResourceNotFound",
]);

const AZURE_UNAUTH_CODES: ReadonlySet<string> = new Set([
  "AuthenticationFailed",
  "AuthorizationFailure",
  "AuthorizationPermissionMismatch",
  "InvalidAuthenticationInfo",
  "InsufficientAccountPermissions",
]);

const AZURE_CONFLICT_CODES: ReadonlySet<string> = new Set([
  "BlobAlreadyExists",
  "ContainerAlreadyExists",
  "ConditionNotMet",
  "LeaseIdMismatchWithBlobOperation",
  "LeaseAlreadyPresent",
]);

/** The fields of an `@azure/storage-blob` `RestError` we classify on. */
interface RestErrorFields {
  code?: string | number;
  details?: { errorCode?: string };
  message?: string;
  statusCode?: number;
}

/** What a thrown Azure error is classified on. */
interface AzureErrorFields {
  code?: string;
  message?: string;
  status?: number;
}

const azureErrorFields = (cause: unknown): AzureErrorFields => {
  // SAFETY: every field is read optionally; a thrown value that is not an
  // Azure RestError (or not even an object) just yields no code/status/message.
  const e = cause as RestErrorFields | null | undefined;

  // Azure RestError carries the storage error code on `details.errorCode`
  // (the value from the response body) and the HTTP status on `statusCode`.
  // The top-level `code` is sometimes the same string and sometimes an SDK
  // class name, so prefer `details.errorCode` when present.
  const code =
    e?.details?.errorCode ?? (isString(e?.code) ? e.code : undefined);

  return {
    ...(code && { code }),
    ...(e?.message && { message: e.message }),
    ...(e?.statusCode !== undefined && { status: e.statusCode }),
  };
};

export const mapAzureError = makeErrorMapper({
  codes: {
    conflict: AZURE_CONFLICT_CODES,
    notFound: AZURE_NOT_FOUND_CODES,
    unauthorized: AZURE_UNAUTH_CODES,
  },
  extract: azureErrorFields,
  providerLabel: "Azure error",
});

// Forward the operation's AbortSignal to the Azure SDK. The SDK types this as
// `AbortSignalLike` (from @azure/abort-controller); a web `AbortSignal`
// satisfies that interface, so it passes through unchanged. Returns `undefined`
// when there's no signal so callers can hand it straight to an optional
// options arg without inventing an empty object.
const abortOpts = (
  signal: AbortSignal | undefined
): { abortSignal: AbortSignal } | undefined =>
  signal ? { abortSignal: signal } : undefined;

// `deleteBlobs` builds this same batch but submits it without an abort signal,
// so a batch the caller has given up on still runs to completion. Build it
// here and submit it under the signal instead.
const submitDeleteBatch = async (
  batchClient: BlobBatchClient,
  blobClients: BlobClient[],
  signal: AbortSignal | undefined
): Promise<BlobBatchSubmitBatchResponse> => {
  const batch = new BlobBatch();

  for (const blobClient of blobClients) {
    // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- sub-requests go in one at a time, in order: the batch response's sub-responses come back in request order
    await batch.deleteBlob(blobClient);
  }

  return batchClient.submitBatch(batch, abortOpts(signal));
};

/** The error for one key of a batch delete, from its sub-response. */
const batchFailure = (
  sub: BlobBatchSubmitBatchResponse["subResponses"][number] | undefined
): FilesError =>
  mapAzureError({
    ...(sub?.errorCode && { details: { errorCode: sub.errorCode } }),
    message:
      sub?.errorCode ??
      `Azure batch delete failed (HTTP ${sub?.status ?? "unknown"})`,
    ...(sub?.status !== undefined && { statusCode: sub.status }),
  });

/**
 * Refuse a key the blob URL can't carry. The SDK encodes the key, but the URL
 * is parsed again before it is sent, which resolves dot segments: a `delete`
 * of `a/../b.txt` removed `b.txt`, and `../x` reached another container.
 */
const assertAddressable = (key: string): void => {
  if (hasDotSegment(key)) {
    throw new FilesError(
      "Invalid",
      `azure: key ${JSON.stringify(key)} has a "." or ".." path segment. A blob URL resolves those, so the request would address a different blob or leave the container. Rename the key.`
    );
  }
};

/**
 * Azure stores a `\` in a blob name as `/`, so `a\b` and `a/b` are one blob.
 * Copying one onto the other does nothing, and a move would then delete it.
 */
const assertDistinct = (from: string, to: string): void => {
  if (from !== to && from.replaceAll("\\", "/") === to.replaceAll("\\", "/")) {
    throw new FilesError(
      "Invalid",
      `azure: ${JSON.stringify(from)} and ${JSON.stringify(to)} name the same blob. Azure stores a backslash in a blob name as "/".`
    );
  }
};

const bufferToUint8 = (buf: Buffer): Uint8Array =>
  new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);

/**
 * Upload a body via the block-blob client. Streams go through `uploadStream`
 * (bufferSize/maxConcurrency are positional); buffered bodies through
 * `uploadData`, where `multipart` maps to `blockSize`/`concurrency`. Both
 * already split large bodies into parallel blocks. `size` is the bytes sent,
 * which for a stream is known only once it's done.
 */
const runAzureUpload = async (
  blockBlob: BlockBlobClient,
  data: Uint8Array | ReadableStream<Uint8Array>,
  writeOpts: BlockBlobParallelUploadOptions,
  blockSize: number | undefined,
  concurrency: number | undefined,
  signal: AbortSignal | undefined
): Promise<{ etag?: string; lastModified?: number; size: number }> => {
  if (data instanceof ReadableStream) {
    const node = toNodeReadable(data, signal);
    let size = 0;

    try {
      const streamed = await blockBlob.uploadStream(
        node,
        blockSize,
        concurrency,
        {
          ...writeOpts,
          onProgress: (progress) => {
            size = progress.loadedBytes;
            writeOpts.onProgress?.(progress);
          },
        }
      );

      return {
        etag: stripEtag(streamed.etag),
        lastModified: streamed.lastModified?.getTime(),
        size,
      };
    } finally {
      // The client leaves a refused upload's source open, and locked.
      node.destroy();
    }
  }

  const uploaded = await blockBlob.uploadData(uint8ToBuffer(data), {
    ...writeOpts,
    ...(blockSize !== undefined && { blockSize }),
    ...(concurrency !== undefined && { concurrency }),
  });

  return {
    etag: stripEtag(uploaded.etag),
    lastModified: uploaded.lastModified?.getTime(),
    size: data.byteLength,
  };
};

const AZURE_DEFAULT_BLOCK_SIZE = 8 * 1024 * 1024;

// Azure keeps a staged block for about a week, whichever upload staged it, so
// the ID carries the upload's own `uploadId`: a resume must not take a block of
// the same size from an abandoned upload for its own. Every ID on a blob has to
// be one length too, and 48 characters is what the Azure SDK's uploads use.
// A token saved before `uploadId` existed resumes with the IDs it staged.
const azureBlockId = (
  partNumber: number,
  uploadId: string | undefined
): string =>
  Buffer.from(
    uploadId
      ? `fls-${uploadId}${String(partNumber).padStart(12, "0")}`
      : `fls-${String(partNumber).padStart(8, "0")}`
  ).toString("base64");

/** The part a staged block holds, or `undefined` if another upload staged it. */
const partNumberOf = (
  blockId: string | undefined,
  uploadId: string | undefined
): number | undefined => {
  const raw = Buffer.from(blockId ?? "", "base64").toString();
  const partNumber = Number(raw.slice(-8));

  return partNumber > 0 && azureBlockId(partNumber, uploadId) === blockId
    ? partNumber
    : undefined;
};

/**
 * Drive a pause-able / resumable upload over Azure block blobs: `stageBlock`
 * per part, `getBlockList("uncommitted")` to discover staged blocks on resume,
 * `commitBlockList` to finalize. Block blobs need no explicit "create" call —
 * staging a block implicitly opens the upload — so `begin` just mints the token.
 */
const createAzureResumableDriver = (
  blockBlob: BlockBlobClient,
  container: string,
  key: string,
  opts: ResumableDriverOptions,
  wrapErr: (cause: unknown) => FilesError
): PartsResumableDriver => {
  let blockSize =
    isObject(opts.multipart) && opts.multipart.partSize
      ? opts.multipart.partSize
      : AZURE_DEFAULT_BLOCK_SIZE;

  let contentType = DEFAULT_CONTENT_TYPE;
  let uploadId: string | undefined;

  return {
    adopt(session: ResumableUploadSession) {
      if (session.provider !== "azure") {
        throw new FilesError(
          "Invalid",
          `Cannot resume a ${session.provider} session on an Azure adapter.`
        );
      }

      if (session.container !== container || session.blob !== key) {
        throw new FilesError(
          "Invalid",
          "Resume token does not match this upload's container/blob."
        );
      }

      ({ blockSize } = session);
      ({ contentType, uploadId } = session);
    },
    begin(meta): Promise<ResumableUploadSession> {
      ({ contentType } = meta);
      uploadId = crypto.randomUUID().replaceAll("-", "");

      return Promise.resolve({
        blob: key,
        blockSize,
        container,
        contentType,
        provider: "azure",
        uploadId,
      });
    },
    async complete(parts: PartMeta[]): Promise<UploadResult> {
      try {
        const committed = await blockBlob.commitBlockList(
          parts.map((part) => azureBlockId(part.partNumber, uploadId)),
          {
            blobHTTPHeaders: {
              blobContentType: contentType,
              ...(opts.cacheControl && { blobCacheControl: opts.cacheControl }),
            },
            ...(opts.metadata && { metadata: opts.metadata }),
          }
        );

        return {
          contentType,
          ...(committed.etag && { etag: stripEtag(committed.etag) }),
          key,
          ...(committed.lastModified && {
            lastModified: committed.lastModified.getTime(),
          }),
          size: parts.reduce((sum, part) => sum + part.size, 0),
        };
      } catch (error) {
        throw wrapErr(error);
      }
    },
    discard() {
      // Uncommitted blocks are garbage-collected by Azure (~7 days). There's no
      // API to drop them explicitly without committing or deleting the blob, so
      // discard is a no-op — abort just stops staging new ones.
      return Promise.resolve();
    },
    mode: "parts",
    get partSize() {
      return blockSize;
    },
    async probe(): Promise<{ committedParts: PartMeta[] }> {
      try {
        // "Committed" here means "staged and skippable", not durable: Azure
        // garbage-collects uncommitted blocks after ~7 days. That can't cause
        // a silent gap — complete()'s commitBlockList names every block id,
        // and Azure rejects the commit (InvalidBlockList) if any expired, so
        // a stale resume fails loudly and a retry re-probes correctly.
        const list = await blockBlob.getBlockList("uncommitted");
        const committedParts: PartMeta[] = [];

        for (const block of list.uncommittedBlocks ?? []) {
          const partNumber = partNumberOf(block.name, uploadId);

          if (partNumber !== undefined) {
            committedParts.push({ partNumber, size: block.size ?? 0 });
          }
        }

        return { committedParts };
      } catch (error) {
        const mapped = wrapErr(error);

        // Before the first block lands there is no blob at all (committed or
        // uncommitted), and Azure answers GetBlockList with 404 — that's an
        // empty session, not a missing upload.
        if (mapped.code === "NotFound") {
          return { committedParts: [] };
        }

        throw mapped;
      }
    },
    async uploadPart({ partNumber, data, signal }): Promise<PartMeta> {
      try {
        await blockBlob.stageBlock(
          azureBlockId(partNumber, uploadId),
          uint8ToBuffer(data),
          data.byteLength,
          signal ? { abortSignal: signal } : undefined
        );

        return { partNumber, size: data.byteLength };
      } catch (error) {
        throw wrapErr(error);
      }
    },
  };
};

interface ConnectionStringParts {
  accountName?: string;
  accountKey?: string;
  endpoint?: string;
  sasToken?: string;
}

const trimSas = (sas: string): string =>
  sas.startsWith("?") ? sas.slice(1) : sas;

const parseConnectionString = (cs: string): ConnectionStringParts => {
  const parts: Record<string, string> = {};

  for (const segment of cs.split(";")) {
    const idx = segment.indexOf("=");

    if (idx === -1) {
      continue;
    }

    const key = segment.slice(0, idx).trim();
    const value = segment.slice(idx + 1).trim();

    if (key) {
      parts[key] = value;
    }
  }

  return {
    ...(parts.AccountName && { accountName: parts.AccountName }),
    ...(parts.AccountKey && { accountKey: parts.AccountKey }),
    ...(parts.BlobEndpoint && { endpoint: parts.BlobEndpoint }),
    ...(parts.SharedAccessSignature && {
      sasToken: trimSas(parts.SharedAccessSignature),
    }),
  };
};

const defaultEndpoint = (accountName: string): string => {
  assertHostSafe("azure adapter", "accountName", accountName);

  return `https://${accountName}.blob.core.windows.net`;
};

interface AzureClientBundle {
  client: BlobServiceClient;
  sharedKey?: StorageSharedKeyCredential;
  signer?: AzureSasSigner;
  accountName?: string;
  endpoint: string;
  sasToken?: string;
  tokenCredential?: TokenCredential;
}

type AzureSasSigner =
  | { kind: "sharedKey"; credential: StorageSharedKeyCredential }
  | {
      kind: "userDelegation";
      client: BlobServiceClient;
      cachedKey?: { key: Promise<UserDelegationKey>; expiresOn: Date };
    };

/**
 * Build the service client for an explicit `endpoint` from a connection
 * string's parsed credentials — `fromConnectionString` has no endpoint
 * override, so an explicit `endpoint` would otherwise be ignored. Returns
 * undefined when the connection string carries neither an account key nor a
 * SAS (e.g. `UseDevelopmentStorage=true`), leaving it to the SDK's parser.
 */
const clientForExplicitEndpoint = (
  endpoint: string,
  sharedKey: StorageSharedKeyCredential | undefined,
  sasToken: string | undefined
): BlobServiceClient | undefined => {
  if (sharedKey) {
    return new BlobServiceClient(endpoint, sharedKey);
  }

  if (sasToken) {
    return new BlobServiceClient(`${endpoint}?${sasToken}`);
  }
};

const buildFromConnectionString = (
  connectionString: string,
  opts: AzureAdapterOptions
): AzureClientBundle => {
  const parsed = parseConnectionString(connectionString);
  const accountName = opts.accountName ?? parsed.accountName;
  const accountKey = opts.accountKey ?? parsed.accountKey;

  const sharedKey =
    accountName && accountKey
      ? new StorageSharedKeyCredential(accountName, accountKey)
      : undefined;

  const client =
    (opts.endpoint &&
      clientForExplicitEndpoint(opts.endpoint, sharedKey, parsed.sasToken)) ||
    BlobServiceClient.fromConnectionString(connectionString);

  const endpoint =
    opts.endpoint ??
    parsed.endpoint ??
    (accountName ? defaultEndpoint(accountName) : client.url);

  return {
    client,
    endpoint,
    ...(accountName && { accountName }),
    ...(sharedKey && { sharedKey }),
    ...(sharedKey && {
      signer: {
        credential: sharedKey,
        kind: "sharedKey",
      } satisfies AzureSasSigner,
    }),
    ...(parsed.sasToken && { sasToken: parsed.sasToken }),
  };
};

const resolveAccountName = (opts: AzureAdapterOptions): string | undefined =>
  opts.accountName ??
  readEnv("AZURE_STORAGE_ACCOUNT_NAME") ??
  readEnv("AZURE_STORAGE_ACCOUNT");

/**
 * Read an auth env var — but only when the caller passed no explicit auth
 * option. An `AZURE_STORAGE_CONNECTION_STRING` or `AZURE_STORAGE_ACCOUNT_KEY`
 * left in the environment must never silently replace an explicit
 * `credential` or `sasToken`.
 */
const readAuthEnv = (
  opts: AzureAdapterOptions,
  ...keys: string[]
): string | undefined => {
  const explicitAuth = [
    opts.connectionString,
    opts.accountKey,
    opts.credential,
    opts.sasToken,
  ].some((value) => value !== undefined);

  if (explicitAuth) {
    return;
  }

  for (const key of keys) {
    const value = readEnv(key);

    if (value !== undefined) {
      return value;
    }
  }
};

/**
 * True when ambient credentials belong to a different account than the
 * `accountName` passed explicitly. An `AZURE_STORAGE_CONNECTION_STRING` (or an
 * `AZURE_STORAGE_ACCOUNT_KEY` / `AZURE_STORAGE_SAS_TOKEN` paired with an env
 * account name) for account B must not authenticate an adapter configured for
 * account A: every data call would hit B, or be signed with A's name and B's
 * key and fail with 403. Account names are case-insensitive. When either side
 * is unknown (no explicit `accountName`, or env credentials that name no
 * account) they are assumed to match.
 */
const isForOtherAccount = (
  opts: AzureAdapterOptions,
  ambientAccount: string | undefined
): boolean =>
  opts.accountName !== undefined &&
  ambientAccount !== undefined &&
  ambientAccount.toLowerCase() !== opts.accountName.toLowerCase();

/**
 * `AZURE_STORAGE_CONNECTION_STRING`, unless an explicit auth option turns the
 * auth env vars off or the connection string names another account than the
 * explicit `accountName`.
 */
const readEnvConnectionString = (
  opts: AzureAdapterOptions
): string | undefined => {
  const connectionString = readAuthEnv(opts, "AZURE_STORAGE_CONNECTION_STRING");

  if (
    connectionString === undefined ||
    isForOtherAccount(opts, parseConnectionString(connectionString).accountName)
  ) {
    return;
  }

  return connectionString;
};

const MISSING_CREDENTIALS_MESSAGE =
  "azure adapter: missing credentials. Pass `connectionString`, or `accountName` together with one of `accountKey`, `credential` (a Microsoft Entra TokenCredential), or `sasToken` — or `accountName` alone for a public-read container. Env fallbacks: AZURE_STORAGE_CONNECTION_STRING, or AZURE_STORAGE_ACCOUNT_NAME (or AZURE_STORAGE_ACCOUNT) with AZURE_STORAGE_ACCOUNT_KEY (or AZURE_STORAGE_KEY) or AZURE_STORAGE_SAS_TOKEN.";

const buildClient = (opts: AzureAdapterOptions): AzureClientBundle => {
  const connectionString =
    opts.connectionString ?? readEnvConnectionString(opts);

  if (connectionString) {
    return buildFromConnectionString(connectionString, opts);
  }

  const accountName = resolveAccountName(opts);

  if (!accountName) {
    throw new FilesError("Invalid", MISSING_CREDENTIALS_MESSAGE);
  }

  // The account-key / SAS env vars pair with the env account name; when the
  // explicit `accountName` is a different account, they aren't its secrets.
  const envSecretsApply = !isForOtherAccount(
    opts,
    readEnv("AZURE_STORAGE_ACCOUNT_NAME") ?? readEnv("AZURE_STORAGE_ACCOUNT")
  );

  const endpoint = opts.endpoint ?? defaultEndpoint(accountName);

  const accountKey =
    opts.accountKey ??
    (envSecretsApply
      ? readAuthEnv(opts, "AZURE_STORAGE_ACCOUNT_KEY", "AZURE_STORAGE_KEY")
      : undefined);

  if (accountKey) {
    const sharedKey = new StorageSharedKeyCredential(accountName, accountKey);

    return {
      accountName,
      client: new BlobServiceClient(endpoint, sharedKey),
      endpoint,
      sharedKey,
      signer: { credential: sharedKey, kind: "sharedKey" },
    };
  }

  if (opts.credential) {
    const client = new BlobServiceClient(endpoint, opts.credential);

    return {
      accountName,
      client,
      endpoint,
      ...(opts.useUserDelegationSas !== false && {
        signer: { client, kind: "userDelegation" } satisfies AzureSasSigner,
      }),
      tokenCredential: opts.credential,
    };
  }

  const sasToken =
    opts.sasToken ??
    (envSecretsApply
      ? readAuthEnv(opts, "AZURE_STORAGE_SAS_TOKEN")
      : undefined);

  if (sasToken) {
    const trimmed = trimSas(sasToken);

    return {
      accountName,
      client: new BlobServiceClient(`${endpoint}?${trimmed}`),
      endpoint,
      sasToken: trimmed,
    };
  }

  // Anonymous — only useful for public-read containers. `url()` and
  // `signedUploadUrl()` will throw because we can't sign.
  return {
    accountName,
    client: new BlobServiceClient(endpoint),
    endpoint,
  };
};

const requireSigner = (signer: AzureSasSigner | undefined): AzureSasSigner => {
  if (!signer) {
    throw new FilesError(
      "Unsupported",
      "azure: cannot sign URLs without a shared key or User Delegation SAS credential. Construct the adapter with `accountKey` + `accountName`, a `connectionString` that contains an account key, or `credential` + `accountName`; or set `publicBaseUrl` for a public container."
    );
  }

  return signer;
};

const getUserDelegationKey = async (
  signer: Extract<AzureSasSigner, { kind: "userDelegation" }>,
  startsOn: Date,
  sasExpiresOn: Date,
  signal: AbortSignal | undefined
): Promise<{ key: UserDelegationKey; expiresOn: Date }> => {
  // Azure's 7-day cap on the key, measured from `startsOn` (already a minute
  // in the past), so clock skew can't push a request over the limit.
  const maxKeyExpiresOn = startsOn.getTime() + USER_DELEGATION_KEY_MAX_MS;

  // The cached key must outlive every SAS it signs, with slack for clock skew
  // — up to that cap, past which the caller clamps the SAS to the key instead.
  const requiredUntil = Math.min(
    sasExpiresOn.getTime() + USER_DELEGATION_KEY_SLACK_MS,
    maxKeyExpiresOn
  );

  let cached = signer.cachedKey;

  if (!cached || cached.expiresOn.getTime() < requiredUntil) {
    // Mint the key with a reuse window *beyond* what this SAS needs (capped at
    // Azure's 7-day max) so subsequent calls reuse it rather than refetching
    // one key per URL — the previous expiry tracked the SAS exactly, so the
    // common default-expiry path never hit the cache.
    const keyExpiresOn = new Date(
      Math.min(requiredUntil + USER_DELEGATION_KEY_TTL_MS, maxKeyExpiresOn)
    );

    // Cached before it resolves, so URLs signed at the same time share the one
    // request instead of each sending their own.
    cached = {
      expiresOn: keyExpiresOn,
      key: signer.client.getUserDelegationKey(startsOn, keyExpiresOn),
    };
    signer.cachedKey = cached;
  }

  // Don't keep a request that failed, or that a caller gave up waiting for: the
  // connection may be dead, and every later URL would wait on it. The next one
  // asks again.
  const forget = (): void => {
    if (signer.cachedKey === cached) {
      delete signer.cachedKey;
    }
  };

  signal?.addEventListener("abort", forget, { once: true });

  try {
    return { expiresOn: cached.expiresOn, key: await cached.key };
  } catch (error) {
    forget();
    throw error;
  } finally {
    signal?.removeEventListener("abort", forget);
  }
};

/**
 * How many bytes a buffered read asks for: `count`, or everything after
 * `offset`, up to what the blob actually holds. `downloadToBuffer` allocates
 * exactly this many bytes and throws when the blob runs out first, whereas the
 * stream path's plain HTTP range is clamped server-side. A start at or past EOF
 * keeps the requested count so Azure answers with its usual InvalidRange, as
 * the stream path does.
 */
const clampRangeCount = (
  offset: number,
  count: number | undefined,
  size: number | undefined
): number | undefined =>
  size !== undefined && offset < size
    ? Math.min(count ?? size, size - offset)
    : count;

const toItem = (item: BlobItemLike): FileInfo => {
  const props = item.properties ?? {};
  const itemEtag = stripEtag(props.etag);

  return {
    contentType: props.contentType ?? DEFAULT_CONTENT_TYPE,
    ...(itemEtag && { etag: itemEtag }),
    key: item.name,
    ...(props.lastModified && {
      lastModified: new Date(props.lastModified).getTime(),
    }),
    ...(item.metadata && {
      metadata: item.metadata,
    }),
    size: Number(props.contentLength ?? 0),
  };
};

export const azure = (opts: AzureAdapterOptions): AzureAdapter => {
  const { container, publicBaseUrl } = opts;

  if (!container) {
    throw new FilesError(
      "Invalid",
      "azure adapter: missing container. Pass `container`."
    );
  }

  const { client, sasToken, signer, tokenCredential } = buildClient(opts);
  const containerClient = client.getContainerClient(container);

  const blobClientFor = (key: string): BlobClient => {
    assertAddressable(key);

    return containerClient.getBlobClient(key);
  };

  const blockBlobClientFor = (key: string): BlockBlobClient => {
    assertAddressable(key);

    return containerClient.getBlockBlobClient(key);
  };

  const defaultUrlExpiresIn =
    opts.defaultUrlExpiresIn ?? DEFAULT_URL_EXPIRES_IN;

  const buildSasUrl = async ({
    contentDisposition,
    contentType,
    expiresIn,
    key,
    permissions,
    signal,
  }: {
    contentDisposition?: string;
    contentType?: string;
    expiresIn: number;
    key: string;
    permissions: "r" | "cw";
    signal: AbortSignal | undefined;
  }): Promise<string> => {
    const resolvedSigner = requireSigner(signer);
    const blobClient = blobClientFor(key);
    const startsOn = new Date(Date.now() - 60_000);
    const expiresOn = new Date(Date.now() + expiresIn * 1000);

    const sasOptions = {
      ...(contentDisposition && { contentDisposition }),
      ...(contentType && { contentType }),
      expiresOn,
      permissions: BlobSASPermissions.parse(permissions),
      protocol: SASProtocol.Https,
      startsOn,
    };

    if (resolvedSigner.kind === "sharedKey") {
      const sas = generateBlobSASQueryParameters(
        {
          ...sasOptions,
          blobName: key,
          containerName: container,
        },
        resolvedSigner.credential
      );

      return `${blobClient.url}?${sas.toString()}`;
    }

    if (expiresIn > USER_DELEGATION_SAS_MAX_SECONDS) {
      throw new FilesError(
        "Invalid",
        `azure: \`expiresIn\` of ${expiresIn}s exceeds the ${USER_DELEGATION_SAS_MAX_SECONDS}s (7-day) maximum for a User Delegation SAS, which cannot outlive the delegation key that signs it. Request a shorter expiry, or sign with an account key (\`accountKey\` or a connection string) for longer-lived URLs.`
      );
    }

    const delegation = await getUserDelegationKey(
      resolvedSigner,
      startsOn,
      expiresOn,
      signal
    );

    return blobClient.generateUserDelegationSasUrl(
      {
        ...sasOptions,
        // Only near the 7-day cap does the key end before the requested
        // expiry (by at most the clock-skew margin); never sign past the key.
        expiresOn: new Date(
          Math.min(expiresOn.getTime(), delegation.expiresOn.getTime())
        ),
      },
      delegation.key
    );
  };

  const buildCopySource = async (
    fromKey: string,
    signal: AbortSignal | undefined
  ): Promise<{ url: string; sourceAuthorization?: HttpAuthorization }> => {
    const baseUrl = blobClientFor(fromKey).url;

    if (signer) {
      return {
        url: await buildSasUrl({
          expiresIn: COPY_SOURCE_SAS_SECONDS,
          key: fromKey,
          permissions: "r",
          signal,
        }),
      };
    }

    if (tokenCredential) {
      // `useUserDelegationSas: false` leaves no SAS signer, and Copy Blob From
      // URL does not authorize a private source with the destination request's
      // token — so send the same Entra token as the source's bearer
      // authorization (`x-ms-copy-source-authorization`).
      const token = await tokenCredential.getToken(
        STORAGE_OAUTH_SCOPE,
        abortOpts(signal)
      );

      if (!token) {
        throw new FilesError(
          "Unauthorized",
          "azure: `credential` returned no access token to authorize the copy source."
        );
      }

      return {
        sourceAuthorization: { scheme: "Bearer", value: token.token },
        url: baseUrl,
      };
    }

    if (sasToken) {
      // The service client was built with the SAS in its URL, and the SDK
      // carries that query through to every blob URL — appending it again
      // would produce `?sv=…?sv=…` and a CannotVerifyCopySource rejection.
      return {
        url: baseUrl.includes("?") ? baseUrl : `${baseUrl}?${sasToken}`,
      };
    }

    // Anonymous mode — only succeeds against public containers. Let Azure
    // return the natural error if it doesn't.
    return { url: baseUrl };
  };

  /**
   * Whether a failed `syncCopyFromURL` is Copy Blob From URL's 256 MiB source
   * cap. The service reports it as a 409 CannotVerifyCopySource — a code it
   * also uses for unreadable sources — so confirm with the source's size
   * before switching to the asynchronous copy. A failed size probe keeps the
   * original error.
   */
  const exceedsSyncCopyLimit = async (
    { code, status }: AzureErrorFields,
    fromKey: string,
    signal: AbortSignal | undefined
  ): Promise<boolean> => {
    if (status !== 409 || code !== "CannotVerifyCopySource") {
      return false;
    }

    try {
      const props = await blobClientFor(fromKey).getProperties(
        abortOpts(signal)
      );

      return (props.contentLength ?? 0) > SYNC_COPY_MAX_BYTES;
    } catch {
      return false;
    }
  };

  /**
   * Copy through the asynchronous Copy Blob (`beginCopyFromURL`), which has no
   * source-size cap, and wait for it to finish. The source is in the same
   * account, so the destination request's own credentials (shared key or
   * Entra token) authorize reading it; a SAS-only client's blob URLs already
   * carry its token. `signal` stops the wait but deliberately doesn't abort
   * the copy: Abort Copy Blob would leave an empty destination blob, while a
   * pending copy blocks other writes to the destination until it completes.
   */
  const copyAsync = async (
    fromKey: string,
    toKey: string,
    signal: AbortSignal | undefined
  ): Promise<void> => {
    const target = blobClientFor(toKey);

    const poller = await target.beginCopyFromURL(
      blobClientFor(fromKey).url,
      abortOpts(signal)
    );

    // `beginCopyFromURL` already started the copy; it is done when the service
    // finished it synchronously. Otherwise poll the destination's copy status
    // ourselves: the SDK's poller never settles on an `aborted` copy.
    if (poller.isDone()) {
      return;
    }

    let delayMs = ASYNC_COPY_POLL_START_MS;

    while (true) {
      // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- polling one pending copy; each check waits for the previous
      await sleep(delayMs, signal);
      // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- see above
      const props = await target.getProperties(abortOpts(signal));

      if (props.copyStatus !== "pending") {
        if (props.copyStatus === "failed" || props.copyStatus === "aborted") {
          throw new FilesError(
            "Provider",
            `azure: copy of "${fromKey}" to "${toKey}" ${props.copyStatus}${props.copyStatusDescription ? `: ${props.copyStatusDescription}` : ""}`
          );
        }

        return;
      }

      delayMs = Math.min(delayMs * 2, ASYNC_COPY_POLL_MAX_MS);
    }
  };

  // A User Delegation SAS is capped at 7 days (`url()` and `signedUploadUrl()`
  // throw above it); account-key SAS has no such limit, so the cap is declared
  // only in user-delegation mode.
  const sasExpiryCap = signer?.kind === "userDelegation" && {
    maxExpiresIn: USER_DELEGATION_SAS_MAX_SECONDS,
  };

  return defineAdapter<AzureAdapter>(mapAzureError, {
    bucket: container,
    capabilities: {
      cacheControl: true,
      delimiter: "any",
      // Blob Storage events through Event Grid.
      events: { format: "azure" },
      metadata: true,
      // A plain `url()` returns the permanent `publicBaseUrl` link when set.
      publicUrl: Boolean(publicBaseUrl),
      rangeRead: true,
      // `copy()` is a server-side `syncCopyFromURL`, or the asynchronous
      // Copy Blob for sources over its 256 MiB cap.
      serverSideCopy: true,
      // `signedUploadUrl()` mints a write SAS — only when a signer exists. A
      // SAS binds neither a size limit nor the request Content-Type, so
      // `maxSize` and `contentType` throw rather than being advisory.
      signedUpload: {
        contentType: false,
        maxSize: false,
        supported: Boolean(signer),
        ...sasExpiryCap,
      },
      // `url()` mints a SAS (or returns `publicBaseUrl` when set and neither
      // `expiresIn` nor a response override is passed) — only when a signer
      // exists; SAS-only and anonymous adapters throw. The SAS binds
      // `responseContentDisposition` as `rscd` and `responseContentType` as
      // `rsct`.
      signedUrl: {
        contentType: true,
        disposition: true,
        expiry: "exact",
        supported: Boolean(signer),
        ...sasExpiryCap,
      },
      uploadProgress: true,
    },
    async copy(from, to, operationOpts) {
      assertDistinct(from, to);

      const signal = operationOpts?.signal;
      const source = await buildCopySource(from, signal);

      try {
        await blobClientFor(to).syncCopyFromURL(source.url, {
          ...abortOpts(signal),
          ...(source.sourceAuthorization && {
            sourceAuthorization: source.sourceAuthorization,
          }),
        });
      } catch (error) {
        if (
          !(await exceedsSyncCopyLimit(azureErrorFields(error), from, signal))
        ) {
          throw error;
        }

        await copyAsync(from, to, signal);
      }
    },
    async delete(key, operationOpts) {
      // `deleteIfExists` keeps `delete()` idempotent across adapters —
      // matches S3's silent-on-missing behavior. Callers who care about
      // the difference between "didn't exist" and "deleted now" should
      // call `head()` first.
      await blobClientFor(key).deleteIfExists(abortOpts(operationOpts?.signal));
    },
    async deleteMany(
      keys,
      deleteOpts?: AdapterDeleteManyOptions
    ): Promise<DeleteManyResult> {
      if (keys.length === 0) {
        return { results: [] };
      }

      // `stopOnError` wants to stop at the first failure, but a batch attempts
      // every key in the chunk regardless — so honor that mode through the
      // sequential fallback (matching supabase's stance).
      if (deleteOpts?.stopOnError) {
        return deleteManyWithFallback(
          keys,
          async (key) => {
            await blobClientFor(key).deleteIfExists();
          },
          deleteOpts,
          mapAzureError
        );
      }

      const batchClient = client.getBlobBatchClient();
      const deleted: string[] = [];
      const errors: BulkError[] = [];
      const addressable: string[] = [];

      // One bad key fails alone, not with the rest of its batch.
      for (const key of keys) {
        try {
          assertAddressable(key);
          addressable.push(key);
        } catch (error) {
          errors.push({ error: mapAzureError(error), key });
        }
      }

      const signal = deleteOpts?.signal;

      for (let i = 0; i < addressable.length; i += AZURE_BATCH_DELETE_MAX) {
        // Once the signal aborts the core has already reported these keys,
        // so send no further batch behind its result (and cancel the one in
        // flight, below).
        throwIfAborted(signal);
        const chunk = addressable.slice(i, i + AZURE_BATCH_DELETE_MAX);

        const blobClients = chunk.map((key) => blobClientFor(key));

        let response: BlobBatchSubmitBatchResponse;

        try {
          // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- chunked batch deletes merged into shared result accumulators in request order
          response = await submitDeleteBatch(batchClient, blobClients, signal);
        } catch (error) {
          // A batch-level failure (auth, transport, malformed batch) fails
          // every key in this chunk.
          const mapped = mapAzureError(error);

          for (const key of chunk) {
            errors.push({ error: mapped, key });
          }

          continue;
        }

        // Sub-responses come back in request order. 2xx = deleted now; 404 =
        // already gone, which stays idempotent like `delete()`; anything else
        // (or a missing sub-response) is a real per-key failure.
        for (const [idx, key] of chunk.entries()) {
          const sub = response.subResponses[idx];
          const status = sub?.status;

          if (status === 404 || (status !== undefined && status < 300)) {
            deleted.push(key);
            continue;
          }

          errors.push({ error: batchFailure(sub), key });
        }
      }

      return errors.length === 0
        ? { results: deleted }
        : { errors, results: deleted };
    },
    async download(key, downloadOpts) {
      const blobClient = blobClientFor(key);
      const range = downloadOpts?.range;
      // Azure takes a byte offset + count rather than an HTTP range string;
      // an omitted `end` maps to an undefined count (read to EOF). The
      // partial response reports the slice length in contentLength, so the
      // size handling below needs no special casing.
      const offset = range?.start ?? 0;

      const count =
        range?.end === undefined ? undefined : range.end - range.start + 1;

      const toMeta = (props: {
        contentType?: string;
        etag?: string;
        lastModified?: Date;
        metadata?: Record<string, string>;
      }) => {
        const etag = stripEtag(props.etag);

        return {
          contentType: props.contentType ?? DEFAULT_CONTENT_TYPE,
          ...(etag && { etag }),
          key,
          ...(props.lastModified && {
            lastModified: props.lastModified.getTime(),
          }),
          ...(props.metadata && { metadata: props.metadata }),
        };
      };

      if (downloadOpts?.as === "stream") {
        const result = await blobClient.download(
          offset,
          count,
          abortOpts(downloadOpts.signal)
        );

        const baseMeta = toMeta(result);
        const size = Number(result.contentLength ?? 0);

        // SAFETY: under Node the SDK's body is a `stream.Readable`
        // (a RetriableReadableStream); its types only describe it
        // through the legacy `NodeJS.ReadableStream` interface, which
        // `Readable.toWeb` does not accept.
        const node = result.readableStreamBody as Readable | undefined;

        if (node) {
          holdErrors(node);
        }

        return createStoredFile(
          { ...baseMeta, size },
          {
            factory: () => {
              if (!node) {
                return new ReadableStream<Uint8Array>({
                  start(controller) {
                    controller.close();
                  },
                });
              }

              return toWebStream(node);
            },
            kind: "stream",
          }
        );
      }

      // Buffer path: fetch the metadata with a HEAD and the bytes via
      // downloadToBuffer (parallel range requests for large blobs). Opening
      // `download()` just for the headers would leave an unread GET body
      // holding its socket until GC. The bytes are read under the HEAD's etag,
      // or an overwrite between two of the ranges would mix both versions.
      const readVersion = async () => {
        const props = await blobClient.getProperties(
          abortOpts(downloadOpts?.signal)
        );

        const buf = await blobClient.downloadToBuffer(
          offset,
          clampRangeCount(offset, count, props.contentLength),
          {
            ...abortOpts(downloadOpts?.signal),
            ...(props.etag && { conditions: { ifMatch: props.etag } }),
          }
        );

        return { buf, props };
      };

      let version: Awaited<ReturnType<typeof readVersion>>;

      try {
        version = await readVersion();
      } catch (error) {
        if (azureErrorFields(error).status !== 412) {
          throw error;
        }

        // Overwritten since the HEAD: read the new version instead.
        version = await readVersion();
      }

      const { buf, props } = version;
      const bytes = bufferToUint8(buf);

      return createStoredFile(
        { ...toMeta(props), size: bytes.byteLength },
        { data: bytes, kind: "buffer" }
      );
    },
    async exists(key, operationOpts) {
      return await blobClientFor(key).exists(abortOpts(operationOpts?.signal));
    },
    async head(key, operationOpts) {
      const blobClient = blobClientFor(key);

      const props = await blobClient.getProperties(
        abortOpts(operationOpts?.signal)
      );

      const etag = stripEtag(props.etag);

      return {
        contentType: props.contentType ?? DEFAULT_CONTENT_TYPE,
        ...(etag && { etag }),
        key,
        ...(props.lastModified && {
          lastModified: props.lastModified.getTime(),
        }),
        ...(props.metadata && { metadata: props.metadata }),
        size: Number(props.contentLength ?? 0),
      };
    },
    async list(options) {
      // Hierarchy listing returns both blobs and "folders" (blobPrefixes);
      // nested so the flat `list` stays simple.
      const listByHierarchy = async (
        delimiter: string
      ): Promise<ListResult> => {
        const iterator = containerClient
          .listBlobsByHierarchy(delimiter, {
            includeMetadata: true,
            ...(options?.prefix && { prefix: options.prefix }),
            ...(options?.signal && { abortSignal: options.signal }),
          })
          .byPage({
            ...(options?.cursor && { continuationToken: options.cursor }),
            ...(options?.limit !== undefined && {
              maxPageSize: options.limit,
            }),
          });

        // `IteratorResult#value` is `any` on the done branch; the page is
        // the typed response, or undefined once the iterator is exhausted.
        const step = await iterator.next();

        const hierarchyPage:
          | ContainerListBlobHierarchySegmentResponse
          | undefined = step.value;

        const segment = hierarchyPage?.segment;
        const prefixes = (segment?.blobPrefixes ?? []).map((p) => p.name);
        const nextToken = hierarchyPage?.continuationToken;

        return {
          items: (segment?.blobItems ?? []).map(toItem),
          ...(nextToken && { cursor: nextToken }),
          ...(prefixes.length && { prefixes }),
        };
      };

      if (options?.delimiter) {
        return await listByHierarchy(options.delimiter);
      }

      const iterator = containerClient
        .listBlobsFlat({
          includeMetadata: true,
          ...(options?.prefix && { prefix: options.prefix }),
          ...(options?.signal && { abortSignal: options.signal }),
        })
        .byPage({
          ...(options?.cursor && { continuationToken: options.cursor }),
          ...(options?.limit !== undefined && {
            maxPageSize: options.limit,
          }),
        });

      // See `listByHierarchy` — type the page rather than read it as `any`.
      const step = await iterator.next();

      const page: ContainerListBlobFlatSegmentResponse | undefined = step.value;

      const segment = page?.segment;
      const items = (segment?.blobItems ?? []).map(toItem);
      const nextToken = page?.continuationToken;

      return {
        items,
        ...(nextToken && { cursor: nextToken }),
      };
    },
    name: "azure",
    raw: client,
    resumableUpload(key, resumableOpts) {
      return createAzureResumableDriver(
        blockBlobClientFor(key),
        container,
        key,
        resumableOpts,
        mapAzureError
      );
    },
    async signedUploadUrl(key, signOpts): Promise<SignedUpload> {
      // Azure SAS has no `content-length-range` policy equivalent — there's
      // no way to enforce a max upload size at the URL level. Throw rather
      // than silently no-op, so callers don't ship a "limit" that does
      // nothing. Same honest-API stance vercel-blob takes on
      // responseContentDisposition.
      if (signOpts.maxSize !== undefined) {
        throw new FilesError(
          "Unsupported",
          "azure: `maxSize` is not supported. Azure SAS has no server-enforced upload size limit equivalent to S3's content-length-range policy. Enforce the limit at your application gateway / proxy before issuing the SAS, or omit `maxSize` and accept the unbounded PUT."
        );
      }

      // `minSize: 0` (no minimum) holds trivially; a positive floor has no
      // SAS equivalent, so fail closed like `maxSize`.
      if (signOpts.minSize !== undefined && signOpts.minSize > 0) {
        throw new FilesError(
          "Unsupported",
          "azure: `minSize` is not supported. Azure SAS has no minimum upload size constraint; pass `minSize: 0` or omit it, and reject small uploads at your application gateway / proxy."
        );
      }

      if (signOpts.contentType !== undefined) {
        throw new FilesError(
          "Unsupported",
          "azure: `contentType` is not supported for signed upload URLs. Azure SAS does not bind the request Content-Type into the signature, so validate it at your application gateway / proxy before issuing the SAS."
        );
      }

      const url = await buildSasUrl({
        expiresIn: signOpts.expiresIn,
        key,
        permissions: "cw",
        signal: signOpts.signal,
      });

      return {
        headers: {
          "x-ms-blob-type": "BlockBlob",
        },
        method: "PUT",
        url,
      };
    },
    async upload(key, body, options) {
      const { cacheControl, metadata, multipart, onProgress, signal } =
        options ?? {};

      const { data, contentType, contentLength } = await normalizeBody(
        body,
        options?.contentType
      );

      const blockBlob = blockBlobClientFor(key);
      // Azure already splits large bodies into parallel blocks; `multipart`
      // only tunes that — block size and how many blocks upload at once.
      const mp = isObject(multipart) ? multipart : undefined;
      const blockSize = mp?.partSize;
      const concurrency = mp?.concurrency;

      const writeOpts = {
        blobHTTPHeaders: {
          blobContentType: contentType,
          ...(cacheControl && { blobCacheControl: cacheControl }),
        },
        ...(metadata && { metadata }),
        ...(signal && { abortSignal: signal }),
        // `loadedBytes` is cumulative; surface it as `loaded`, pairing it with
        // the known length when we have one. Works for both upload paths below.
        ...(onProgress && {
          onProgress: ({ loadedBytes }: { loadedBytes: number }) =>
            onProgress(
              contentLength === undefined
                ? { loaded: loadedBytes }
                : { loaded: loadedBytes, total: contentLength }
            ),
        }),
      };

      const { etag, lastModified, size } = await runAzureUpload(
        blockBlob,
        data,
        writeOpts,
        blockSize,
        concurrency,
        signal
      );

      return {
        contentType,
        ...(etag && { etag }),
        key,
        ...(lastModified !== undefined && { lastModified }),
        size,
      } satisfies UploadResult;
    },
    async url(key, urlOpts): Promise<string> {
      const strategy = resolveUrlStrategy({
        expiresIn: urlOpts?.expiresIn,
        publicBaseUrl,
        responseContentDisposition: urlOpts?.responseContentDisposition,
        responseContentType: urlOpts?.responseContentType,
      });

      if (strategy === "public" && publicBaseUrl) {
        return joinPublicUrl(publicBaseUrl, key);
      }

      // Awaited so a rejected signing call (e.g. a 403 fetching the user
      // delegation key) is mapped here instead of escaping as a raw error.
      return await buildSasUrl({
        contentDisposition: urlOpts?.responseContentDisposition,
        contentType: urlOpts?.responseContentType,
        expiresIn: urlOpts?.expiresIn ?? defaultUrlExpiresIn,
        key,
        permissions: "r",
        signal: urlOpts?.signal,
      });
    },
  });
};

interface BlobItemLike {
  name: string;
  properties?: {
    contentLength?: number;
    contentType?: string;
    etag?: string;
    lastModified?: Date | string;
  };
  metadata?: Record<string, string>;
}
