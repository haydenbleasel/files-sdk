import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Buffer } from "node:buffer";
import { PassThrough, Readable } from "node:stream";

import type { AzureAdapter } from "../src/azure/index.js";
import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectSourceReleased, refuseUpload } from "./refused-upload.js";

const lastOptsOf = (m: { mock: { calls: unknown[][] } }) =>
  m.mock.calls.at(-1)?.at(-1) as { abortSignal?: AbortSignal } | undefined;

const STABLE_LAST_MODIFIED = "2024-01-02T03:04:05.000Z";
const STABLE_LAST_MODIFIED_MS = new Date(STABLE_LAST_MODIFIED).getTime();
const ACCOUNT = "acct";
const CONTAINER = "uploads";
const BLOB_BASE = `https://${ACCOUNT}.blob.core.windows.net/${CONTAINER}`;
const CONNECTION_STRING = `DefaultEndpointsProtocol=https;AccountName=${ACCOUNT};AccountKey=a2V5;EndpointSuffix=core.windows.net`;

const baseProps = () => ({
  contentLength: 5,
  contentType: "text/plain",
  etag: '"etag-a"',
  lastModified: new Date(STABLE_LAST_MODIFIED),
  metadata: { foo: "bar" },
});

/** Azure's answer to a read whose `ifMatch` no longer names the blob. */
const conditionNotMet = () =>
  Object.assign(new Error("The condition specified was not met."), {
    details: { errorCode: "ConditionNotMet" },
    statusCode: 412,
  });

const drainStream = async (stream: Readable, opts: unknown): Promise<void> => {
  let loadedBytes = 0;

  // for-await over a Readable is the lint-clean way to consume a stream
  // without `new Promise(...)`. The mock uses this so tests don't deadlock
  // on the writer-side promise the real SDK returns.
  for await (const chunk of stream) {
    loadedBytes += (chunk as Uint8Array).byteLength;
  }

  // The SDK reports the running total as each block lands.
  (
    opts as { onProgress?: (event: { loadedBytes: number }) => void }
  ).onProgress?.({ loadedBytes });
};

const uploadDataResponse = () => ({
  etag: '"etag-a"',
  lastModified: new Date(STABLE_LAST_MODIFIED),
});

const uploadStreamResponse = () => ({
  etag: '"etag-stream"',
  lastModified: new Date(STABLE_LAST_MODIFIED),
});

const uploadDataMock = mock((_data: unknown, _opts: unknown) =>
  Promise.resolve(uploadDataResponse())
);

const uploadStreamMock = mock(
  async (
    stream: Readable,
    _bufferSize: unknown,
    _maxConcurrency: unknown,
    opts: unknown
  ) => {
    await drainStream(stream, opts);

    return uploadStreamResponse();
  }
);

const stageBlockMock = mock(
  (_blockId: string, _body: unknown, _length: number, _opts: unknown) =>
    Promise.resolve({})
);

const getBlockListMock = mock((_listType: string) =>
  Promise.resolve({ uncommittedBlocks: [] as { name: string; size: number }[] })
);

const commitBlockListMock = mock((_blockIds: string[], _opts: unknown) =>
  Promise.resolve({
    etag: '"etag-committed"',
    lastModified: new Date(STABLE_LAST_MODIFIED),
  })
);

interface DownloadResult {
  contentLength?: number;
  contentType?: string;
  etag?: string;
  lastModified?: Date;
  metadata?: Record<string, string>;
  readableStreamBody?: Readable;
}

const downloadMock = mock((): Promise<DownloadResult> =>
  Promise.resolve({
    ...baseProps(),
    readableStreamBody: Readable.from([Buffer.from("hello")]),
  })
);

const downloadToBufferMock = mock(() => Promise.resolve(Buffer.from("hello")));
const existsMock = mock(() => Promise.resolve(true));

const getPropertiesMock = mock((): Promise<DownloadResult> =>
  Promise.resolve(baseProps())
);

const deleteIfExistsMock = mock(() => Promise.resolve({ succeeded: true }));

const syncCopyFromURLMock = mock((_source: string) =>
  Promise.resolve({ copyStatus: "success" })
);

// `beginCopyFromURL` starts the copy and resolves a poller; `isDone()` is true
// when the service finished it synchronously.
const beginCopyFromURLMock = mock((_source: string, _opts?: unknown) =>
  Promise.resolve({ isDone: (): boolean => true })
);

// The real SDK builds blob URLs by appending to the service URL's path, so a
// SAS query given to the BlobServiceClient constructor is carried through to
// every `getBlobClient(key).url`. Mirror that here.
let serviceQuery = "";
const blobUrlOf = (key: string): string => `${BLOB_BASE}/${key}${serviceQuery}`;

const generateUserDelegationSasUrlMock = mock(
  (
    key: string,
    opts: {
      contentDisposition?: string;
      contentType?: string;
      expiresOn: Date;
      permissions: { toString: () => string };
    },
    _delegationKey: unknown
  ) => {
    const params = new URLSearchParams({
      se: opts.expiresOn.toISOString(),
      sig: "delegated",
      sp: opts.permissions.toString(),
    });

    if (opts.contentDisposition) {
      params.set("rscd", opts.contentDisposition);
    }

    if (opts.contentType) {
      params.set("rsct", opts.contentType);
    }

    return Promise.resolve(`${blobUrlOf(key)}?${params.toString()}`);
  }
);

const getUserDelegationKeyMock = mock((_startsOn: Date, expiresOn: Date) =>
  Promise.resolve({ signedExpiresOn: expiresOn, value: "delegation-key" })
);

const makeBlobClient = (key: string) => ({
  beginCopyFromURL: beginCopyFromURLMock,
  delete: deleteIfExistsMock,
  deleteIfExists: deleteIfExistsMock,
  download: downloadMock,
  downloadToBuffer: downloadToBufferMock,
  exists: existsMock,
  generateUserDelegationSasUrl: (opts: unknown, delegationKey: unknown) =>
    generateUserDelegationSasUrlMock(key, opts as never, delegationKey),
  getProperties: getPropertiesMock,
  syncCopyFromURL: syncCopyFromURLMock,
  url: blobUrlOf(key),
});

const makeBlockBlobClient = (key: string) => ({
  ...makeBlobClient(key),
  commitBlockList: commitBlockListMock,
  getBlockList: getBlockListMock,
  stageBlock: stageBlockMock,
  uploadData: uploadDataMock,
  uploadStream: uploadStreamMock,
});

const getBlobClientMock = mock((key: string) => makeBlobClient(key));
const getBlockBlobClientMock = mock((key: string) => makeBlockBlobClient(key));

interface BlobItemFixture {
  name: string;
  properties: ReturnType<typeof baseProps>;
  metadata?: Record<string, string>;
}

const makeListPage = (
  blobItems: BlobItemFixture[],
  continuationToken = ""
) => ({
  continuationToken,
  segment: { blobItems },
});

interface ListOptsFixture {
  includeMetadata?: boolean;
  prefix?: string;
}

// The service only returns blob metadata when the listing asks for
// `include=metadata`, which the SDK sends for `includeMetadata: true`.
const withMetadata = (
  opts: ListOptsFixture | undefined,
  item: BlobItemFixture
): BlobItemFixture =>
  opts?.includeMetadata ? { ...item, metadata: { foo: "bar" } } : item;

const defaultListPage = (opts?: ListOptsFixture) =>
  makeListPage(
    [
      withMetadata(opts, { name: "a/1.txt", properties: baseProps() }),
      withMetadata(opts, { name: "a/2.txt", properties: baseProps() }),
    ],
    ""
  );

const listBlobsFlatMock = mock((opts?: ListOptsFixture) => {
  listBlobsFlatMock.lastOpts = opts;

  return {
    byPage(byPageOpts?: { continuationToken?: string; maxPageSize?: number }) {
      listBlobsFlatMock.lastByPageOpts = byPageOpts;

      return {
        next: () =>
          Promise.resolve({ done: false, value: defaultListPage(opts) }),
      };
    },
  };
}) as ReturnType<typeof mock> & {
  lastOpts?: ListOptsFixture;
  lastByPageOpts?: { continuationToken?: string; maxPageSize?: number };
};

const listBlobsByHierarchyMock = mock(
  (delimiter: string, opts?: ListOptsFixture) => {
    listBlobsByHierarchyMock.lastDelimiter = delimiter;
    listBlobsByHierarchyMock.lastOpts = opts;

    return {
      byPage(byPageOpts?: {
        continuationToken?: string;
        maxPageSize?: number;
      }) {
        listBlobsByHierarchyMock.lastByPageOpts = byPageOpts;

        return {
          next: () =>
            Promise.resolve({
              done: false,
              value: {
                continuationToken: "",
                segment: {
                  blobItems: [
                    withMetadata(opts, {
                      name: "a/1.txt",
                      properties: baseProps(),
                    }),
                  ],
                  blobPrefixes: [{ name: "a/b/" }, { name: "a/c/" }],
                },
              },
            }),
        };
      },
    };
  }
) as ReturnType<typeof mock> & {
  lastByPageOpts?: { continuationToken?: string; maxPageSize?: number };
  lastDelimiter?: string;
  lastOpts?: ListOptsFixture;
};

const getContainerClientMock = mock((_name: string) => ({
  getBlobClient: getBlobClientMock,
  getBlockBlobClient: getBlockBlobClientMock,
  listBlobsByHierarchy: listBlobsByHierarchyMock,
  listBlobsFlat: listBlobsFlatMock,
}));

// Blob Batch API: a BlobBatch collects one delete sub-request per blob client,
// and submitBatch returns one sub-response per sub-request, in request order.
// Status is keyed off the blob URL so a test can mix outcomes: "missing" → 404
// (idempotent), "denied" → 403 (per-key error), "batchboom" in any key → a
// batch-level throw. Everything else → 202 (deleted).
class BlobBatchStub {
  readonly blobClients: { url: string }[] = [];

  deleteBlob(blobClient: { url: string }) {
    this.blobClients.push(blobClient);

    return Promise.resolve();
  }
}

const submitBatchMock = mock(
  (batch: BlobBatchStub, _options?: { abortSignal?: AbortSignal }) => {
    const { blobClients } = batch;

    if (blobClients.some((c) => c.url.includes("batchboom"))) {
      return Promise.reject(
        Object.assign(new Error("batch rejected"), {
          details: { errorCode: "AuthorizationFailure" },
          statusCode: 403,
        })
      );
    }

    const subResponses = blobClients.map((c) => {
      if (c.url.includes("missing")) {
        return { errorCode: "BlobNotFound", status: 404 };
      }

      if (c.url.includes("denied")) {
        return { errorCode: "AuthorizationFailure", status: 403 };
      }

      return { status: 202 };
    });

    return Promise.resolve({
      subResponses,
      subResponsesFailedCount: subResponses.filter((s) => s.status >= 300)
        .length,
      subResponsesSucceededCount: subResponses.filter((s) => s.status < 300)
        .length,
    });
  }
);

const getBlobBatchClientMock = mock(() => ({ submitBatch: submitBatchMock }));

const sharedKeyInstances: { accountName: string; accountKey: string }[] = [];

class BlobServiceClientStub {
  static lastInit?: {
    kind: "fromConnectionString" | "ctor";
    arg: unknown;
    credential?: unknown;
  };

  url: string;

  static fromConnectionString(cs: string): BlobServiceClientStub {
    BlobServiceClientStub.lastInit = { arg: cs, kind: "fromConnectionString" };

    return new BlobServiceClientStub(
      `https://${ACCOUNT}.blob.core.windows.net`
    );
  }

  constructor(url: string, _credential?: unknown) {
    BlobServiceClientStub.lastInit ??= {
      arg: url,
      credential: _credential,
      kind: "ctor",
    };
    this.url = url;
    serviceQuery = new URL(url).search;
  }

  // oxlint-disable-next-line class-methods-use-this
  getUserDelegationKey(startsOn: Date, expiresOn: Date) {
    return getUserDelegationKeyMock(startsOn, expiresOn);
  }

  // oxlint-disable-next-line class-methods-use-this
  getContainerClient(name: string) {
    return getContainerClientMock(name);
  }

  // oxlint-disable-next-line class-methods-use-this
  getBlobBatchClient() {
    return getBlobBatchClientMock();
  }
}

// oxlint-disable-next-line max-classes-per-file
class StorageSharedKeyCredentialStub {
  accountName: string;
  accountKey: string;

  constructor(accountName: string, accountKey: string) {
    this.accountName = accountName;
    this.accountKey = accountKey;
    sharedKeyInstances.push({ accountKey, accountName });
  }
}

const generateBlobSASQueryParametersMock = mock(
  (
    opts: {
      blobName: string;
      containerName: string;
      permissions: { toString: () => string };
      expiresOn: Date;
      contentDisposition?: string;
      contentType?: string;
    },
    _credential: unknown
  ) => {
    const perms = opts.permissions.toString();

    const params = new URLSearchParams({
      se: opts.expiresOn.toISOString(),
      sig: "stub",
      sp: perms,
    });

    if (opts.contentDisposition) {
      params.set("rscd", opts.contentDisposition);
    }

    if (opts.contentType) {
      params.set("rsct", opts.contentType);
    }

    return {
      toString: () => params.toString(),
    };
  }
);

mock.module("@azure/storage-blob", () => ({
  BlobBatch: BlobBatchStub,
  BlobSASPermissions: {
    parse: (s: string) => ({ toString: () => s }),
  },
  BlobServiceClient: BlobServiceClientStub,
  ContainerSASPermissions: {
    parse: (s: string) => ({ toString: () => s }),
  },
  SASProtocol: { Https: "https" },
  StorageSharedKeyCredential: StorageSharedKeyCredentialStub,
  generateBlobSASQueryParameters: generateBlobSASQueryParametersMock,
}));

const { azure, mapAzureError } = await import("../src/azure/index.js");

const AZURE_ENV_KEYS = [
  "AZURE_STORAGE_CONNECTION_STRING",
  "AZURE_STORAGE_ACCOUNT_NAME",
  "AZURE_STORAGE_ACCOUNT",
  "AZURE_STORAGE_ACCOUNT_KEY",
  "AZURE_STORAGE_KEY",
  "AZURE_STORAGE_SAS_TOKEN",
] as const;

// Run `fn` with exactly `vars` set among the Azure env vars, then restore.
const withAzureEnv = <T>(
  vars: Partial<Record<(typeof AZURE_ENV_KEYS)[number], string>>,
  fn: () => T
): T => {
  const saved = AZURE_ENV_KEYS.map((key) => [key, process.env[key]] as const);

  for (const key of AZURE_ENV_KEYS) {
    // oxlint-disable-next-line no-dynamic-delete
    delete process.env[key];
  }

  Object.assign(process.env, vars);

  try {
    return fn();
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) {
        // oxlint-disable-next-line no-dynamic-delete
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

const fakeCredential = (token: string | null = "t") => ({
  getToken: mock((_scope: string | string[], _opts?: unknown) =>
    Promise.resolve(
      token === null ? null : { expiresOnTimestamp: Date.now() + 60_000, token }
    )
  ),
});

const SEVEN_DAYS_S = 7 * 24 * 60 * 60;

// Copy Blob From URL's answer for a source over its 256 MiB cap.
const oversizedSyncCopy = () =>
  Object.assign(
    new Error(
      "The source request body is too large and exceeds the maximum permissible limit (256MB)."
    ),
    { details: { errorCode: "CannotVerifyCopySource" }, statusCode: 409 }
  );

beforeEach(() => {
  uploadDataMock.mockClear();
  uploadStreamMock.mockClear();
  downloadMock.mockClear();
  downloadToBufferMock.mockClear();
  existsMock.mockClear();
  getPropertiesMock.mockClear();
  deleteIfExistsMock.mockClear();
  submitBatchMock.mockClear();
  getBlobBatchClientMock.mockClear();
  syncCopyFromURLMock.mockClear();
  getBlobClientMock.mockClear();
  getBlockBlobClientMock.mockClear();
  getContainerClientMock.mockClear();
  stageBlockMock.mockClear();
  stageBlockMock.mockImplementation(() => Promise.resolve({}));
  getBlockListMock.mockClear();
  getBlockListMock.mockImplementation(() =>
    Promise.resolve({ uncommittedBlocks: [] })
  );
  commitBlockListMock.mockClear();
  commitBlockListMock.mockImplementation(() =>
    Promise.resolve({
      etag: '"etag-committed"',
      lastModified: new Date(STABLE_LAST_MODIFIED),
    })
  );
  listBlobsFlatMock.mockClear();
  generateBlobSASQueryParametersMock.mockClear();
  generateUserDelegationSasUrlMock.mockClear();
  getUserDelegationKeyMock.mockClear();

  uploadDataMock.mockImplementation(() =>
    Promise.resolve(uploadDataResponse())
  );
  uploadStreamMock.mockImplementation(
    async (
      stream: Readable,
      _bufferSize: unknown,
      _maxConcurrency: unknown,
      opts: unknown
    ) => {
      await drainStream(stream, opts);

      return uploadStreamResponse();
    }
  );
  downloadMock.mockImplementation(() =>
    Promise.resolve({
      ...baseProps(),
      readableStreamBody: Readable.from([Buffer.from("hello")]),
    })
  );
  downloadToBufferMock.mockImplementation(() =>
    Promise.resolve(Buffer.from("hello"))
  );
  existsMock.mockImplementation(() => Promise.resolve(true));
  getPropertiesMock.mockImplementation(() => Promise.resolve(baseProps()));
  deleteIfExistsMock.mockImplementation(() =>
    Promise.resolve({ succeeded: true })
  );
  syncCopyFromURLMock.mockImplementation(() =>
    Promise.resolve({ copyStatus: "success" })
  );
  beginCopyFromURLMock.mockClear();
  beginCopyFromURLMock.mockImplementation(() =>
    Promise.resolve({ isDone: () => true })
  );

  sharedKeyInstances.length = 0;
  serviceQuery = "";
  BlobServiceClientStub.lastInit = undefined;
  listBlobsFlatMock.lastOpts = undefined;
  listBlobsFlatMock.lastByPageOpts = undefined;
});

const makeFiles = () =>
  new Files({
    adapter: azure({
      accountKey: "secret",
      accountName: ACCOUNT,
      container: CONTAINER,
    }),
  });

const propsWith = (extra: Record<string, unknown>) =>
  Promise.resolve({ ...baseProps(), ...extra } as DownloadResult);

const sharedKeyAdapter = () =>
  azure({ accountKey: "k", accountName: ACCOUNT, container: CONTAINER });

const batchFiles = () =>
  new Files({
    adapter: azure({
      accountKey: "k",
      accountName: ACCOUNT,
      container: CONTAINER,
    }),
  });

describe("azure adapter", () => {
  describe("construction", () => {
    test("missing container throws", () => {
      expect(() =>
        azure({ accountKey: "k", accountName: ACCOUNT, container: "" })
      ).toThrow(/container/u);
      expect(() =>
        azure({ accountKey: "k", accountName: ACCOUNT, container: "" })
      ).toThrow(expect.objectContaining({ code: "Invalid" }));
    });

    test("an accountName that would change the host is refused", () => {
      const accountName = "evil.example/";

      for (const auth of [
        {},
        { accountKey: Buffer.from("key").toString("base64") },
        { credential: fakeCredential() },
        { sasToken: "sv=1&sig=SECRET" },
      ]) {
        expect(() =>
          azure({ accountName, container: CONTAINER, ...auth })
        ).toThrow(/`accountName` is part of the request's host name/u);
      }
    });

    test("missing credentials throws with a helpful message", () => {
      expect(() => azure({ container: CONTAINER })).toThrow(
        /missing credentials/u
      );
    });

    test("the missing-credentials message lists every accepted option and env var", () => {
      withAzureEnv({}, () => {
        let message = "";

        try {
          azure({ container: CONTAINER });
        } catch (error) {
          ({ message } = error as Error);
        }

        for (const hint of [
          "`connectionString`",
          "`accountKey`",
          "`credential`",
          "`sasToken`",
          "AZURE_STORAGE_CONNECTION_STRING",
          "AZURE_STORAGE_ACCOUNT_NAME",
          "AZURE_STORAGE_ACCOUNT_KEY",
          "AZURE_STORAGE_SAS_TOKEN",
        ]) {
          expect(message).toContain(hint);
        }
      });
    });

    describe("env fallbacks never override explicit auth", () => {
      test("an env connection string does not replace an explicit credential", () => {
        withAzureEnv(
          { AZURE_STORAGE_CONNECTION_STRING: CONNECTION_STRING },
          () => {
            const credential = fakeCredential();
            azure({ accountName: ACCOUNT, container: CONTAINER, credential });
            expect(BlobServiceClientStub.lastInit?.kind).toBe("ctor");
            expect(BlobServiceClientStub.lastInit?.credential).toBe(credential);
            expect(sharedKeyInstances).toHaveLength(0);
          }
        );
      });

      test("an env account key does not replace an explicit sasToken", () => {
        withAzureEnv({ AZURE_STORAGE_ACCOUNT_KEY: "env-key" }, () => {
          const adapter = azure({
            accountName: ACCOUNT,
            container: CONTAINER,
            sasToken: "?sig=explicit",
          });

          expect(BlobServiceClientStub.lastInit?.arg).toBe(
            `https://${ACCOUNT}.blob.core.windows.net?sig=explicit`
          );
          expect(sharedKeyInstances).toHaveLength(0);
          expect(adapter.capabilities?.signedUrl?.supported).toBe(false);
        });
      });

      test("an env account key does not replace an explicit credential", () => {
        withAzureEnv({ AZURE_STORAGE_KEY: "env-key" }, () => {
          const credential = fakeCredential();
          azure({ accountName: ACCOUNT, container: CONTAINER, credential });
          expect(BlobServiceClientStub.lastInit?.credential).toBe(credential);
          expect(sharedKeyInstances).toHaveLength(0);
        });
      });

      test("an env SAS token does not replace an explicit credential", () => {
        withAzureEnv({ AZURE_STORAGE_SAS_TOKEN: "sig=env" }, () => {
          const credential = fakeCredential();
          azure({ accountName: ACCOUNT, container: CONTAINER, credential });
          expect(BlobServiceClientStub.lastInit?.arg).toBe(
            `https://${ACCOUNT}.blob.core.windows.net`
          );
        });
      });

      test("with no explicit auth, the env connection string is used", () => {
        withAzureEnv(
          { AZURE_STORAGE_CONNECTION_STRING: CONNECTION_STRING },
          () => {
            azure({ container: CONTAINER });
            expect(BlobServiceClientStub.lastInit?.kind).toBe(
              "fromConnectionString"
            );
            expect(sharedKeyInstances).toHaveLength(1);
          }
        );
      });

      test("with no explicit auth, env account name + key build a shared-key client", () => {
        withAzureEnv(
          {
            AZURE_STORAGE_ACCOUNT: ACCOUNT,
            AZURE_STORAGE_KEY: "env-key",
          },
          () => {
            azure({ container: CONTAINER });
            expect(sharedKeyInstances).toEqual([
              { accountKey: "env-key", accountName: ACCOUNT },
            ]);
          }
        );
      });

      test("with no explicit auth, the env SAS token is used", () => {
        withAzureEnv(
          {
            AZURE_STORAGE_ACCOUNT_NAME: ACCOUNT,
            AZURE_STORAGE_SAS_TOKEN: "?sig=env",
          },
          () => {
            azure({ container: CONTAINER });
            expect(BlobServiceClientStub.lastInit?.arg).toBe(
              `https://${ACCOUNT}.blob.core.windows.net?sig=env`
            );
          }
        );
      });
    });

    describe("env credentials for another account never apply to an explicit accountName", () => {
      const OTHER_CONNECTION_STRING =
        "DefaultEndpointsProtocol=https;AccountName=acctb;AccountKey=a2V5Qg==;EndpointSuffix=core.windows.net";

      test("an env connection string naming another account is ignored", async () => {
        await withAzureEnv(
          { AZURE_STORAGE_CONNECTION_STRING: OTHER_CONNECTION_STRING },
          async () => {
            const adapter = azure({
              accountName: ACCOUNT,
              container: CONTAINER,
            });

            // Built for the named account (anonymously: no secret of its own
            // in the environment), never from acctb's connection string.
            expect(BlobServiceClientStub.lastInit).toEqual({
              arg: `https://${ACCOUNT}.blob.core.windows.net`,
              credential: undefined,
              kind: "ctor",
            });
            expect(sharedKeyInstances).toHaveLength(0);
            expect(adapter.capabilities?.signedUrl?.supported).toBe(false);
            await expect(adapter.url("k.txt")).rejects.toMatchObject({
              code: "Unsupported",
            });
          }
        );
      });

      test("an env connection string for the same account (any case) still applies", () => {
        withAzureEnv(
          {
            AZURE_STORAGE_CONNECTION_STRING: CONNECTION_STRING.replace(
              `AccountName=${ACCOUNT}`,
              `AccountName=${ACCOUNT.toUpperCase()}`
            ),
          },
          () => {
            azure({ accountName: ACCOUNT, container: CONTAINER });
            expect(BlobServiceClientStub.lastInit?.kind).toBe(
              "fromConnectionString"
            );
            expect(sharedKeyInstances).toEqual([
              { accountKey: "a2V5", accountName: ACCOUNT },
            ]);
          }
        );
      });

      test("an env connection string that names no account still applies", () => {
        withAzureEnv(
          { AZURE_STORAGE_CONNECTION_STRING: "UseDevelopmentStorage=true" },
          () => {
            azure({ accountName: "devstoreaccount1", container: CONTAINER });
            expect(BlobServiceClientStub.lastInit?.kind).toBe(
              "fromConnectionString"
            );
          }
        );
      });

      test("an env account key paired with another env account name is ignored", () => {
        withAzureEnv(
          {
            AZURE_STORAGE_ACCOUNT_KEY: "env-key",
            AZURE_STORAGE_ACCOUNT_NAME: "acctb",
          },
          () => {
            azure({ accountName: ACCOUNT, container: CONTAINER });
            expect(sharedKeyInstances).toHaveLength(0);
            expect(BlobServiceClientStub.lastInit?.arg).toBe(
              `https://${ACCOUNT}.blob.core.windows.net`
            );
          }
        );
      });

      test("an env SAS token paired with another env account name is ignored", () => {
        withAzureEnv(
          {
            AZURE_STORAGE_ACCOUNT: "acctb",
            AZURE_STORAGE_SAS_TOKEN: "?sig=env",
          },
          () => {
            azure({ accountName: ACCOUNT, container: CONTAINER });
            expect(BlobServiceClientStub.lastInit?.arg).toBe(
              `https://${ACCOUNT}.blob.core.windows.net`
            );
          }
        );
      });

      test("an env account key with no env account name pairs with the explicit accountName", () => {
        withAzureEnv({ AZURE_STORAGE_ACCOUNT_KEY: "env-key" }, () => {
          azure({ accountName: ACCOUNT, container: CONTAINER });
          expect(sharedKeyInstances).toEqual([
            { accountKey: "env-key", accountName: ACCOUNT },
          ]);
        });
      });
    });

    describe("an explicit endpoint wins over the connection string's", () => {
      const ENDPOINT = "http://127.0.0.1:10000/devstoreaccount1";

      test("account-key connection string: builds against the explicit endpoint", () => {
        azure({
          connectionString: CONNECTION_STRING,
          container: CONTAINER,
          endpoint: ENDPOINT,
        });
        expect(BlobServiceClientStub.lastInit?.kind).toBe("ctor");
        expect(BlobServiceClientStub.lastInit?.arg).toBe(ENDPOINT);
        expect(BlobServiceClientStub.lastInit?.credential).toEqual({
          accountKey: "a2V5",
          accountName: ACCOUNT,
        });
      });

      test("SAS connection string: carries the SAS onto the explicit endpoint", async () => {
        const adapter = azure({
          connectionString: `BlobEndpoint=https://${ACCOUNT}.blob.core.windows.net;SharedAccessSignature=?sig=cs-sas`,
          container: CONTAINER,
          endpoint: ENDPOINT,
        });

        expect(BlobServiceClientStub.lastInit?.arg).toBe(
          `${ENDPOINT}?sig=cs-sas`
        );
        expect(sharedKeyInstances).toHaveLength(0);
        getBlobClientMock.mockImplementationOnce((key: string) => ({
          ...makeBlobClient(key),
          url: `${BLOB_BASE}/${key}`,
        }));
        await adapter.copy("a.txt", "b.txt");
        expect(syncCopyFromURLMock.mock.calls[0]?.[0]).toBe(
          `${BLOB_BASE}/a.txt?sig=cs-sas`
        );
      });

      test("a connection string without a key or SAS still goes through the SDK parser", () => {
        azure({
          connectionString: "UseDevelopmentStorage=true",
          container: CONTAINER,
          endpoint: ENDPOINT,
        });
        expect(BlobServiceClientStub.lastInit?.kind).toBe(
          "fromConnectionString"
        );
      });
    });

    test("connectionString builds via fromConnectionString and recovers shared key", () => {
      const adapter = azure({
        connectionString: CONNECTION_STRING,
        container: CONTAINER,
      });

      expect(adapter.bucket).toBe(CONTAINER);
      expect(adapter.name).toBe("azure");
      expect(BlobServiceClientStub.lastInit?.kind).toBe("fromConnectionString");
      expect(sharedKeyInstances).toHaveLength(1);
      expect(sharedKeyInstances[0]?.accountName).toBe(ACCOUNT);
    });

    test("a trailing `;` in the connection string still recovers the shared key", () => {
      azure({
        connectionString: `${CONNECTION_STRING};`,
        container: CONTAINER,
      });
      expect(sharedKeyInstances).toHaveLength(1);
      expect(sharedKeyInstances[0]?.accountName).toBe(ACCOUNT);
    });

    test("accountName + accountKey constructs StorageSharedKeyCredential", () => {
      azure({
        accountKey: "secret",
        accountName: ACCOUNT,
        container: CONTAINER,
      });
      expect(BlobServiceClientStub.lastInit?.kind).toBe("ctor");
      expect(sharedKeyInstances).toHaveLength(1);
      expect(sharedKeyInstances[0]).toEqual({
        accountKey: "secret",
        accountName: ACCOUNT,
      });
    });

    test("accountName + sasToken constructs without shared key", () => {
      azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=abc",
      });
      expect(BlobServiceClientStub.lastInit?.kind).toBe("ctor");
      expect(sharedKeyInstances).toHaveLength(0);
      expect(BlobServiceClientStub.lastInit?.arg).toBe(
        `https://${ACCOUNT}.blob.core.windows.net?sig=abc`
      );
    });

    test("anonymous construction (accountName only) succeeds for public-read containers", () => {
      const adapter = azure({ accountName: ACCOUNT, container: CONTAINER });
      expect(adapter.name).toBe("azure");
      expect(sharedKeyInstances).toHaveLength(0);
    });

    test("accountName + TokenCredential constructs a token-authenticated client", () => {
      const credential = {
        getToken: mock(() =>
          Promise.resolve({
            expiresOnTimestamp: Date.now() + 60_000,
            token: "t",
          })
        ),
      };

      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential,
      });

      expect(adapter.name).toBe("azure");
      expect(BlobServiceClientStub.lastInit?.kind).toBe("ctor");
      expect(BlobServiceClientStub.lastInit?.arg).toBe(
        `https://${ACCOUNT}.blob.core.windows.net`
      );
      expect(BlobServiceClientStub.lastInit?.credential).toBe(credential);
      expect(sharedKeyInstances).toHaveLength(0);
    });
  });

  describe("upload", () => {
    test("forwards uploadData progress to onProgress with total", async () => {
      uploadDataMock.mockImplementationOnce((_data: unknown, opts: unknown) => {
        const { onProgress } = opts as {
          onProgress?: (e: { loadedBytes: number }) => void;
        };

        onProgress?.({ loadedBytes: 3 });
        onProgress?.({ loadedBytes: 5 });

        return Promise.resolve(uploadDataResponse());
      });

      const files = new Files({
        adapter: azure({
          accountKey: "secret",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const events: { loaded: number; total?: number }[] = [];
      await files.upload("a.txt", "hello", {
        onProgress: (p) => events.push(p),
      });
      expect(events).toEqual([
        { loaded: 3, total: 5 },
        { loaded: 5, total: 5 },
      ]);
    });

    test("buffer body returns metadata from uploadData response", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "secret",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const result = await files.upload("a.txt", "hello", {
        cacheControl: "public, max-age=60",
        contentType: "text/plain",
        metadata: { author: "me" },
      });

      expect(result.key).toBe("a.txt");
      expect(result.size).toBe(5);
      expect(result.contentType).toBe("text/plain");
      expect(result.etag).toBe("etag-a");
      expect(result.lastModified).toBe(STABLE_LAST_MODIFIED_MS);

      expect(uploadDataMock).toHaveBeenCalledTimes(1);
      const [uploadCall] = uploadDataMock.mock.calls;

      if (!uploadCall) {
        throw new Error("expected uploadData to have been called");
      }

      const [data, opts] = uploadCall;
      expect(Buffer.isBuffer(data)).toBe(true);

      const o = opts as {
        blobHTTPHeaders: { blobContentType: string; blobCacheControl?: string };
        metadata?: Record<string, string>;
      };

      expect(o.blobHTTPHeaders.blobContentType).toBe("text/plain");
      expect(o.blobHTTPHeaders.blobCacheControl).toBe("public, max-age=60");
      expect(o.metadata).toEqual({ author: "me" });
    });

    test("multipart maps partSize/concurrency to uploadData blockSize/concurrency", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      await adapter.upload("a.bin", new Uint8Array([1, 2, 3, 4]), {
        multipart: { concurrency: 6, partSize: 8 * 1024 * 1024 },
      });
      const [uploadCall] = uploadDataMock.mock.calls;

      if (!uploadCall) {
        throw new Error("expected uploadData to have been called");
      }

      const [, opts] = uploadCall;
      const o = opts as { blockSize?: number; concurrency?: number };
      expect(o.blockSize).toBe(8 * 1024 * 1024);
      expect(o.concurrency).toBe(6);
    });

    test("multipart maps partSize/concurrency to uploadStream positional args", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("hello"));
          c.close();
        },
      });

      await adapter.upload("s.bin", stream, {
        multipart: { concurrency: 6, partSize: 8 * 1024 * 1024 },
      });
      const [streamCall] = uploadStreamMock.mock.calls;

      if (!streamCall) {
        throw new Error("expected uploadStream to have been called");
      }

      const [, bufferSize, maxConcurrency] = streamCall;
      expect(bufferSize).toBe(8 * 1024 * 1024);
      expect(maxConcurrency).toBe(6);
    });

    test("Uint8Array passes a Buffer to uploadData", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      await adapter.upload("a.bin", new Uint8Array([1, 2, 3, 4]));
      const [uploadCall] = uploadDataMock.mock.calls;

      if (!uploadCall) {
        throw new Error("expected uploadData to have been called");
      }

      const [data] = uploadCall;
      expect(Buffer.isBuffer(data)).toBe(true);
      expect((data as Buffer).byteLength).toBe(4);
    });

    test("ArrayBuffer surfaces full byteLength", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const ab = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]).buffer;
      const result = await adapter.upload("a.bin", ab);
      expect(result.size).toBe(8);
      expect(result.contentType).toBe("application/octet-stream");
      const [uploadCall] = uploadDataMock.mock.calls;

      if (!uploadCall) {
        throw new Error("expected uploadData to have been called");
      }

      const [data] = uploadCall;
      expect((data as Buffer).byteLength).toBe(8);
    });

    test("ArrayBufferView (DataView at offset) respects byteOffset and byteLength", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      // 16-byte buffer with a 10-byte view starting at offset 4. Adapter
      // must respect the view's bounds, not over-read into adjacent bytes.
      const view = new DataView(new ArrayBuffer(16), 4, 10);
      const result = await adapter.upload("v.bin", view);
      expect(result.size).toBe(10);
      const [uploadCall] = uploadDataMock.mock.calls;

      if (!uploadCall) {
        throw new Error("expected uploadData to have been called");
      }

      const [data] = uploadCall;
      expect((data as Buffer).byteLength).toBe(10);
    });

    test("Blob preserves its contentType when caller doesn't override", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const blob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], {
        type: "image/jpeg",
      });

      const result = await adapter.upload("photo.jpg", blob);
      expect(result.size).toBe(3);
      expect(result.contentType).toBe("image/jpeg");
    });

    test("Blob with explicit contentType override wins", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const blob = new Blob(["hello"], { type: "text/plain" });

      const result = await adapter.upload("a.bin", blob, {
        contentType: "application/octet-stream",
      });

      expect(result.contentType).toBe("application/octet-stream");
    });

    test("ReadableStream goes through uploadStream and reports the bytes sent", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("hello"));
          c.close();
        },
      });

      const result = await adapter.upload("s.txt", stream);
      expect(uploadStreamMock).toHaveBeenCalledTimes(1);
      expect(uploadDataMock).not.toHaveBeenCalled();
      expect(result.size).toBe(5);
      expect(result.etag).toBe("etag-stream");
      // A lookup could be refused, or find another writer's blob.
      expect(getPropertiesMock).not.toHaveBeenCalled();
    });

    test("a refused upload lets go of its source", async () => {
      uploadStreamMock.mockImplementationOnce(refuseUpload);

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
        retries: 0,
      });

      await expectSourceReleased((source) => files.upload("s.txt", source));
    });

    test("ReadableStream progress has no total", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const stream = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("hello"));
          c.close();
        },
      });

      const events: { loaded: number; total?: number }[] = [];

      const result = await adapter.upload("s.txt", stream, {
        onProgress: (p) => events.push(p),
      });

      expect(events).toEqual([{ loaded: 5 }]);
      expect(result.size).toBe(5);
    });
  });

  describe("download", () => {
    test("buffered: returns body and metadata", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt");
      expect(await got.text()).toBe("hello");
      expect(got.size).toBe(5);
      expect(got.type).toBe("text/plain");
      expect(got.etag).toBe("etag-a");
      expect(got.metadata).toEqual({ foo: "bar" });
      // Metadata comes from a HEAD, not a GET whose body is never drained.
      expect(getPropertiesMock).toHaveBeenCalledTimes(1);
      expect(downloadMock).not.toHaveBeenCalled();
      expect(downloadToBufferMock).toHaveBeenCalledTimes(1);
    });

    test("as: 'stream' returns a lazy stream — no fetch until .stream() called", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt", { as: "stream" });
      expect(downloadToBufferMock).not.toHaveBeenCalled();
      const reader = got.stream().getReader();
      let total = 0;

      while (true) {
        // eslint-disable-next-line no-await-in-loop -- sequentially draining a stream reader
        const { value, done } = await reader.read();

        if (done) {
          break;
        }

        if (value) {
          total += value.byteLength;
        }
      }

      expect(total).toBe(5);
    });

    test("range maps to a blob offset/count and reports the slice length", async () => {
      downloadToBufferMock.mockImplementationOnce(
        (offset?: number, count?: number) => {
          const full = Buffer.from("hello");
          const start = offset ?? 0;

          return Promise.resolve(
            full.subarray(
              start,
              count === undefined ? undefined : start + count
            )
          );
        }
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt", {
        range: { end: 3, start: 1 },
      });

      expect(await got.text()).toBe("ell");
      expect(got.size).toBe(3);

      const call = downloadToBufferMock.mock.calls[0] as
        | [number?, number?, ...unknown[]]
        | undefined;

      expect(call?.[0]).toBe(1);
      expect(call?.[1]).toBe(3);
    });

    test("open-ended range passes an undefined count (read to EOF)", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await files.download("a.txt", { as: "stream", range: { start: 2 } });

      const call = downloadMock.mock.calls[0] as
        | [number?, number?, ...unknown[]]
        | undefined;

      expect(call?.[0]).toBe(2);
      expect(call?.[1]).toBeUndefined();
    });

    test("as: 'stream' survives a connection that drops before the body is read", async () => {
      const body = new PassThrough();
      downloadMock.mockImplementationOnce(() =>
        Promise.resolve({ ...baseProps(), readableStreamBody: body })
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt", { as: "stream" });

      // An `error` event nobody listens for is an uncaught exception, which
      // would fail this test from outside it.
      body.destroy(new Error("connection reset"));
      await Bun.sleep(5);

      await expect(got.stream().getReader().read()).rejects.toThrow(
        "connection reset"
      );
    });

    test("as: 'stream' yields an empty stream when SDK omits readableStreamBody", async () => {
      // The Azure SDK occasionally returns the metadata envelope without a
      // readable body (e.g. zero-byte blobs). The adapter's stream factory
      // should fall through to an immediately-closed ReadableStream rather
      // than crashing on `Readable.toWeb(undefined)`.
      downloadMock.mockImplementationOnce(() =>
        Promise.resolve({ ...baseProps(), readableStreamBody: undefined })
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt", { as: "stream" });
      const reader = got.stream().getReader();
      const { done, value } = await reader.read();
      expect(done).toBe(true);
      expect(value).toBeUndefined();
    });

    test("buffered: download tolerates a response missing etag and metadata", async () => {
      // stripEtag's `if (!etag) return undefined` branch runs when the SDK
      // doesn't echo an ETag back (e.g. anonymous-read responses).
      getPropertiesMock.mockImplementationOnce(() =>
        Promise.resolve({
          contentLength: 5,
          contentType: "text/plain",
          lastModified: new Date(STABLE_LAST_MODIFIED),
        })
      );

      const got = await azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      }).download("a.txt");

      expect(await got.text()).toBe("hello");
      expect(got.etag).toBeUndefined();
      expect(got.metadata).toBeUndefined();
    });

    test("buffered: reads the version its HEAD described, sized by that HEAD", async () => {
      await makeFiles().download("a.txt");
      expect(getPropertiesMock).toHaveBeenCalledTimes(1);
      expect(downloadToBufferMock.mock.calls.at(-1) as unknown).toEqual([
        0,
        5,
        { conditions: { ifMatch: '"etag-a"' } },
      ]);

      await makeFiles().download("a.txt", { range: { start: 2 } });
      expect(downloadToBufferMock.mock.calls.at(-1) as unknown).toEqual([
        2,
        3,
        { conditions: { ifMatch: '"etag-a"' } },
      ]);
    });

    test("buffered: an overwrite between the HEAD and the read returns the new version", async () => {
      downloadToBufferMock
        .mockImplementationOnce(() => Promise.reject(conditionNotMet()))
        .mockImplementationOnce(() => Promise.resolve(Buffer.from("newer!")));
      getPropertiesMock
        .mockImplementationOnce(() => Promise.resolve(baseProps()))
        .mockImplementationOnce(() =>
          Promise.resolve({
            ...baseProps(),
            contentLength: 6,
            etag: '"etag-b"',
          })
        );

      const got = await makeFiles().download("a.txt");
      expect(await got.text()).toBe("newer!");
      expect(got.etag).toBe("etag-b");
      expect(downloadToBufferMock.mock.calls.at(-1) as unknown).toEqual([
        0,
        6,
        { conditions: { ifMatch: '"etag-b"' } },
      ]);
    });

    test("buffered: a blob overwritten again on the second read is a Conflict", async () => {
      downloadToBufferMock.mockImplementation(() =>
        Promise.reject(conditionNotMet())
      );

      await expect(makeFiles().download("a.txt")).rejects.toMatchObject({
        code: "Conflict",
      });
      expect(downloadToBufferMock).toHaveBeenCalledTimes(2);
    });

    test("buffered: a range `end` past EOF is clamped to the blob size", async () => {
      downloadToBufferMock.mockImplementationOnce(
        (offset?: number, count?: number) => {
          const full = Buffer.from("hello");
          const start = offset ?? 0;
          const end = count === undefined ? full.length : start + count;

          // The real SDK allocates `count` bytes and throws when the blob
          // runs out first.
          if (end > full.length) {
            return Promise.reject(
              new RangeError("Stream drains before getting enough data")
            );
          }

          return Promise.resolve(full.subarray(start, end));
        }
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const got = await files.download("a.txt", {
        range: { end: 99, start: 2 },
      });

      expect(await got.text()).toBe("llo");
      expect(got.size).toBe(3);

      const call = downloadToBufferMock.mock.calls[0] as
        | [number?, number?, ...unknown[]]
        | undefined;

      expect(call?.[1]).toBe(3);
    });

    test("buffered: a range starting past EOF keeps its count (Azure answers InvalidRange)", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      await adapter.download("a.txt", { range: { end: 19, start: 10 } });

      const call = downloadToBufferMock.mock.calls[0] as
        | [number?, number?, ...unknown[]]
        | undefined;

      expect(call?.[0]).toBe(10);
      expect(call?.[1]).toBe(10);
    });
  });

  describe("head", () => {
    test("returns metadata only and does not pre-fetch the body", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const info = await files.head("a.txt");
      expect(info.size).toBe(5);
      expect(info.contentType).toBe("text/plain");
      expect(info.etag).toBe("etag-a");
      expect(info).not.toHaveProperty("text");
      expect(downloadToBufferMock).not.toHaveBeenCalled();
    });
  });

  describe("exists", () => {
    test("returns true when the blob exists", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await expect(files.exists("a.txt")).resolves.toBe(true);
    });

    test("returns false when the blob is missing", async () => {
      existsMock.mockImplementationOnce(() => Promise.resolve(false));

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await expect(files.exists("missing.txt")).resolves.toBe(false);
    });

    test("rethrows non-NotFound errors from blobClient.exists()", async () => {
      existsMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { statusCode: 403 }))
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await expect(files.exists("a.txt")).rejects.toMatchObject({
        code: "Unauthorized",
      });
    });

    test("swallows a NotFound *thrown* by blobClient.exists()", async () => {
      // Happy path returns true/false; the SDK can also throw a 404 in some
      // configurations — the adapter should still report `false`.
      existsMock.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("BlobNotFound"), { statusCode: 404 })
        )
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await expect(files.exists("missing.txt")).resolves.toBe(false);
    });
  });

  describe("delete", () => {
    test("delegates to deleteIfExists", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await files.delete("a.txt");
      expect(deleteIfExistsMock).toHaveBeenCalledTimes(1);
    });

    test("does NOT throw on missing blob (idempotent — divergent from gcs)", async () => {
      deleteIfExistsMock.mockImplementationOnce(() =>
        Promise.resolve({ succeeded: false })
      );

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await expect(files.delete("nope.txt")).resolves.toBeUndefined();
    });
  });

  describe("deleteMany", () => {
    test("uses the Blob Batch API; 2xx and 404 both count as deleted", async () => {
      const files = batchFiles();
      const result = await files.delete(["a.txt", "missing.txt", "b.txt"]);
      expect(submitBatchMock).toHaveBeenCalledTimes(1);
      expect(result.results).toEqual(["a.txt", "missing.txt", "b.txt"]);
      expect(result.errors).toBeUndefined();
    });

    test("collects a per-key failure from a non-404 sub-response", async () => {
      const files = batchFiles();
      const result = await files.delete(["ok.txt", "denied.txt"]);
      expect(result.results).toEqual(["ok.txt"]);
      expect(result.errors).toEqual([
        {
          error: expect.objectContaining({ code: "Unauthorized" }),
          key: "denied.txt",
        },
      ]);
    });

    test("a sub-response without an error code, or a missing one, names its HTTP status", async () => {
      submitBatchMock.mockImplementationOnce(() =>
        Promise.resolve({
          subResponses: [{ status: 500 }],
          subResponsesFailedCount: 1,
          subResponsesSucceededCount: 0,
        })
      );
      const files = batchFiles();
      const result = await files.delete(["a.txt", "b.txt"]);
      expect(result.results).toEqual([]);
      expect(
        result.errors?.map((e) => [e.key, e.error.code, e.error.message])
      ).toEqual([
        ["a.txt", "Provider", expect.stringContaining("(HTTP 500)")],
        ["b.txt", "Provider", expect.stringContaining("(HTTP unknown)")],
      ]);
    });

    test("a batch-level failure fails every key in the chunk", async () => {
      const files = batchFiles();
      const result = await files.delete(["x.txt", "batchboom.txt"]);
      expect(result.results).toEqual([]);
      expect(result.errors).toHaveLength(2);
      expect(result.errors?.[0]?.error.code).toBe("Unauthorized");
    });

    test("a bulk delete with stopOnError runs per key through deleteIfExists", async () => {
      const files = batchFiles();

      const result = await files.delete(["a.txt", "b.txt"], {
        stopOnError: true,
      });

      expect(submitBatchMock).not.toHaveBeenCalled();
      expect(deleteIfExistsMock).toHaveBeenCalledTimes(2);
      expect(result.results).toEqual(["a.txt", "b.txt"]);
    });

    test("stopOnError falls back to sequential deleteIfExists", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      deleteIfExistsMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { statusCode: 403 }))
      );

      const result = await adapter.deleteMany?.(["a.txt", "b.txt"], {
        stopOnError: true,
      });

      expect(submitBatchMock).not.toHaveBeenCalled();
      expect(deleteIfExistsMock).toHaveBeenCalledTimes(1);
      expect(result?.results).toEqual([]);
      expect(result?.errors).toEqual([
        {
          error: expect.objectContaining({ code: "Unauthorized" }),
          key: "a.txt",
        },
      ]);
    });

    test("empty key list is a no-op", async () => {
      const files = batchFiles();
      const result = await files.delete([]);
      expect(submitBatchMock).not.toHaveBeenCalled();
      expect(result.results).toEqual([]);
    });

    test("submits each batch under the signal and sends no further batch once it aborts", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const controller = new AbortController();
      const keys = Array.from({ length: 300 }, (_, i) => `k${i}.txt`);
      submitBatchMock.mockImplementationOnce(({ blobClients }) => {
        // The core's slice timeout fires while the first batch is in flight.
        controller.abort(new Error("timed out"));

        return Promise.resolve({
          subResponses: blobClients.map(() => ({ status: 202 })),
          subResponsesFailedCount: 0,
          subResponsesSucceededCount: blobClients.length,
        });
      });
      await expect(
        adapter.deleteMany?.(keys, { signal: controller.signal })
      ).rejects.toMatchObject({ aborted: true });
      expect(submitBatchMock).toHaveBeenCalledTimes(1);
      const [batch, options] = submitBatchMock.mock.calls[0] ?? [];
      // The first 256 keys went out in order, with the signal that can cancel
      // the request in flight.
      expect(batch?.blobClients.map((c) => c.url)).toEqual(
        keys.slice(0, 256).map((key) => expect.stringContaining(key))
      );
      expect(options).toEqual({ abortSignal: controller.signal });
    });
  });

  describe("copy", () => {
    test("a source over the 256 MiB sync-copy cap falls back to the asynchronous copy", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      getPropertiesMock.mockImplementationOnce(() =>
        propsWith({ contentLength: 300 * 1024 * 1024 })
      );
      const { signal } = new AbortController();
      await sharedKeyAdapter().copy("big.bin", "copy.bin", { signal });
      expect(beginCopyFromURLMock).toHaveBeenCalledTimes(1);
      const [source, opts] = beginCopyFromURLMock.mock.calls[0] ?? [];
      // Same-account source: the destination request's shared key authorizes
      // the read, so no SAS is minted for it.
      expect(source).toBe(`${BLOB_BASE}/big.bin`);
      expect((opts as { abortSignal?: AbortSignal }).abortSignal).toBe(signal);
    });

    test("a pending asynchronous copy is polled until it succeeds", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      beginCopyFromURLMock.mockImplementationOnce(() =>
        Promise.resolve({ isDone: () => false })
      );
      getPropertiesMock
        .mockImplementationOnce(() => propsWith({ contentLength: 2 ** 30 }))
        .mockImplementationOnce(() => propsWith({ copyStatus: "pending" }))
        .mockImplementationOnce(() => propsWith({ copyStatus: "success" }));
      await sharedKeyAdapter().copy("big.bin", "copy.bin");
      // One size probe on the source, then two status polls.
      expect(getPropertiesMock).toHaveBeenCalledTimes(3);
    });

    test("a failed asynchronous copy throws Provider with the service's reason", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      beginCopyFromURLMock.mockImplementationOnce(() =>
        Promise.resolve({ isDone: () => false })
      );
      getPropertiesMock
        .mockImplementationOnce(() => propsWith({ contentLength: 2 ** 30 }))
        .mockImplementationOnce(() =>
          propsWith({ copyStatus: "failed", copyStatusDescription: "500 boom" })
        );
      await expect(
        sharedKeyAdapter().copy("big.bin", "copy.bin")
      ).rejects.toMatchObject({
        code: "Provider",
        message: expect.stringContaining("failed: 500 boom"),
      });
    });

    test("an aborted asynchronous copy throws instead of polling forever", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      beginCopyFromURLMock.mockImplementationOnce(() =>
        Promise.resolve({ isDone: () => false })
      );
      getPropertiesMock
        .mockImplementationOnce(() => propsWith({ contentLength: 2 ** 30 }))
        .mockImplementationOnce(() => propsWith({ copyStatus: "aborted" }));
      await expect(
        sharedKeyAdapter().copy("big.bin", "copy.bin")
      ).rejects.toMatchObject({
        code: "Provider",
        message: expect.stringMatching(/aborted$/u),
      });
    });

    test("the signal stops waiting on a pending asynchronous copy", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      beginCopyFromURLMock.mockImplementationOnce(() =>
        Promise.resolve({ isDone: () => false })
      );
      getPropertiesMock.mockImplementationOnce(() =>
        propsWith({ contentLength: 2 ** 30 })
      );
      const controller = new AbortController();

      const pending = sharedKeyAdapter().copy("big.bin", "copy.bin", {
        signal: controller.signal,
      });

      controller.abort(new Error("stop"));
      await expect(pending).rejects.toMatchObject({
        aborted: true,
        code: "Provider",
      });
      // Aborted during the first back-off: never polled the destination.
      expect(getPropertiesMock).toHaveBeenCalledTimes(1);
    });

    test("a 409 CannotVerifyCopySource for a small source keeps the original error", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      getPropertiesMock.mockImplementationOnce(() =>
        propsWith({ contentLength: 1024 })
      );
      await expect(
        sharedKeyAdapter().copy("a.txt", "b.txt")
      ).rejects.toMatchObject({ code: "Conflict" });
      expect(beginCopyFromURLMock).not.toHaveBeenCalled();
    });

    test("a failed size probe keeps the original sync-copy error", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(oversizedSyncCopy())
      );
      getPropertiesMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("gone"), { statusCode: 404 }))
      );
      await expect(
        sharedKeyAdapter().copy("a.txt", "b.txt")
      ).rejects.toMatchObject({
        code: "Conflict",
        message: expect.stringContaining("256MB"),
      });
      expect(beginCopyFromURLMock).not.toHaveBeenCalled();
    });

    test("same-container copy: source URL has a SAS appended in shared-key mode", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      await files.copy("a.txt", "b.txt");
      expect(syncCopyFromURLMock).toHaveBeenCalledTimes(1);
      const [copyCall] = syncCopyFromURLMock.mock.calls;

      if (!copyCall) {
        throw new Error("expected syncCopyFromURL to have been called");
      }

      const [source] = copyCall;
      expect(source).toContain(`${BLOB_BASE}/a.txt?`);
      expect(source).toContain("sig=");
      expect(generateBlobSASQueryParametersMock).toHaveBeenCalled();
    });

    test("TokenCredential mode signs the copy source with a user delegation SAS", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      await adapter.copy("a.txt", "b.txt");
      const [copyCall] = syncCopyFromURLMock.mock.calls;

      if (!copyCall) {
        throw new Error("expected syncCopyFromURL to have been called");
      }

      const [source] = copyCall;
      expect(source).toContain(`${BLOB_BASE}/a.txt?`);
      expect(source).toContain("sig=delegated");
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);
      expect(generateUserDelegationSasUrlMock).toHaveBeenCalledTimes(1);
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("TokenCredential mode without user delegation SAS authorizes the source with a bearer token", async () => {
      const credential = fakeCredential("entra-token");

      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential,
        useUserDelegationSas: false,
      });

      await adapter.copy("a.txt", "b.txt");

      const [copyCall] = syncCopyFromURLMock.mock.calls as unknown as [
        string,
        { sourceAuthorization?: { scheme: string; value: string } },
      ][];

      expect(copyCall?.[0]).toBe(`${BLOB_BASE}/a.txt`);
      expect(copyCall?.[1].sourceAuthorization).toEqual({
        scheme: "Bearer",
        value: "entra-token",
      });
      expect(credential.getToken.mock.calls[0]?.[0]).toBe(
        "https://storage.azure.com/.default"
      );
      expect(getUserDelegationKeyMock).not.toHaveBeenCalled();
    });

    test("TokenCredential mode without user delegation SAS fails loud when no token is issued", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(null),
        useUserDelegationSas: false,
      });

      const rejection = await adapter
        .copy("a.txt", "b.txt")
        .catch((error) => error);

      expect(rejection).toBeInstanceOf(FilesError);
      expect((rejection as FilesError).code).toBe("Unauthorized");
      expect(syncCopyFromURLMock).not.toHaveBeenCalled();
    });

    test("anonymous mode (no key, no SAS) uses the bare blob URL as the copy source", async () => {
      const adapter = azure({ accountName: ACCOUNT, container: CONTAINER });
      await adapter.copy("a.txt", "b.txt");
      const [copyCall] = syncCopyFromURLMock.mock.calls;

      if (!copyCall) {
        throw new Error("expected syncCopyFromURL to have been called");
      }

      const [source] = copyCall;
      expect(source).toBe(`${BLOB_BASE}/a.txt`);
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("sas-only mode uses the SAS the service client already carries on the blob URL", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=existing-sas",
      });

      await adapter.copy("a.txt", "b.txt");
      const [copyCall] = syncCopyFromURLMock.mock.calls;

      if (!copyCall) {
        throw new Error("expected syncCopyFromURL to have been called");
      }

      const [source] = copyCall;
      // Exactly one query string — the SDK already appended the SAS from the
      // service URL, so appending it again would yield `?sig=…?sig=…`.
      expect(source).toBe(`${BLOB_BASE}/a.txt?sig=existing-sas`);
      expect(source.split("?")).toHaveLength(2);
      expect(new URL(source).searchParams.getAll("sig")).toEqual([
        "existing-sas",
      ]);
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("sas-only mode appends the SAS when the blob URL has no query", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=existing-sas",
      });

      getBlobClientMock.mockImplementationOnce((key: string) => ({
        ...makeBlobClient(key),
        url: `${BLOB_BASE}/${key}`,
      }));
      await adapter.copy("a.txt", "b.txt");
      const [copyCall] = syncCopyFromURLMock.mock.calls;

      if (!copyCall) {
        throw new Error("expected syncCopyFromURL to have been called");
      }

      const [source] = copyCall;
      expect(source).toBe(`${BLOB_BASE}/a.txt?sig=existing-sas`);
    });
  });

  describe("list", () => {
    test("forwards prefix/limit/cursor and surfaces continuationToken", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const out = await files.list({
        cursor: "tok-1",
        limit: 10,
        prefix: "a/",
      });

      expect(out.items.map((i) => i.key)).toEqual(["a/1.txt", "a/2.txt"]);
      expect(listBlobsFlatMock.lastOpts?.prefix).toBe("a/");
      expect(listBlobsFlatMock.lastByPageOpts?.continuationToken).toBe("tok-1");
      expect(listBlobsFlatMock.lastByPageOpts?.maxPageSize).toBe(10);
      // Metadata is only returned when the listing asks for it.
      expect(listBlobsFlatMock.lastOpts?.includeMetadata).toBe(true);
      expect(out.items.map((i) => i.metadata)).toEqual([
        { foo: "bar" },
        { foo: "bar" },
      ]);
    });

    test("a delimiter lists via hierarchy and maps blobPrefixes", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const out = await files.list({ delimiter: "/", prefix: "a/" });
      expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
      expect(out.prefixes).toEqual(["a/b/", "a/c/"]);
      expect(listBlobsByHierarchyMock.lastDelimiter).toBe("/");
      expect(listBlobsByHierarchyMock.lastOpts?.prefix).toBe("a/");
      expect(listBlobsByHierarchyMock.lastOpts?.includeMetadata).toBe(true);
      expect(out.items[0]?.metadata).toEqual({ foo: "bar" });
    });

    test("a delimiter listing forwards limit and cursor to the page request", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      await adapter.list({ cursor: "tok", delimiter: "/", limit: 2 });
      expect(listBlobsByHierarchyMock.lastByPageOpts).toEqual({
        continuationToken: "tok",
        maxPageSize: 2,
      });
    });

    test("returns continuationToken as cursor when more pages exist", async () => {
      listBlobsFlatMock.mockImplementationOnce(() => ({
        byPage: () => ({
          next: () =>
            Promise.resolve({
              done: false,
              value: makeListPage(
                [{ name: "a/1.txt", properties: baseProps() }],
                "next-tok"
              ),
            }),
        }),
      }));

      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const out = await files.list();
      expect(out.cursor).toBe("next-tok");
    });

    test("omits cursor when continuationToken is empty", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      const out = await files.list();
      expect(out.cursor).toBeUndefined();
    });
  });

  describe("url", () => {
    test("publicBaseUrl short-circuits and skips signing", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
          publicBaseUrl: "https://cdn.example.com",
        }),
      });

      expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("expiresIn forces signing even with publicBaseUrl set", async () => {
      const files = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
          publicBaseUrl: "https://cdn.example.com",
        }),
      });

      expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
      const before = Date.now();
      const url = await files.url("a.txt", { expiresIn: 60 });
      expect(url).toContain(`${BLOB_BASE}/a.txt?`);
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateBlobSASQueryParameters to have been called"
        );
      }

      const [opts] = signCall;
      expect(opts.expiresOn.getTime()).toBeLessThanOrEqual(
        before + 60_000 + 5000
      );
    });

    test("expiresIn with publicBaseUrl but no signer is refused as Unsupported", async () => {
      const files = new Files({
        adapter: azure({
          accountName: ACCOUNT,
          container: CONTAINER,
          publicBaseUrl: "https://cdn.example.com",
        }),
      });

      expect(await files.url("a.txt")).toBe("https://cdn.example.com/a.txt");

      const err = await files
        .url("a.txt", { expiresIn: 60 })
        .catch((error: unknown) => error);

      expect(err).toBeInstanceOf(FilesError);
      expect((err as FilesError).code).toBe("Unsupported");
    });

    test("publicBaseUrl tolerates trailing slash", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
        publicBaseUrl: "https://cdn.example.com/",
      });

      expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    });

    test("falls back to a signed read URL when no publicBaseUrl", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const url = await adapter.url("a.txt");
      expect(url).toContain(`${BLOB_BASE}/a.txt?`);
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateBlobSASQueryParameters to have been called"
        );
      }

      const [opts] = signCall;
      expect(opts.permissions.toString()).toBe("r");
      expect(opts.expiresOn.getTime()).toBeGreaterThan(Date.now());
    });

    test("honors per-call expiresIn", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const before = Date.now();
      await adapter.url("a.txt", { expiresIn: 60 });
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateBlobSASQueryParameters to have been called"
        );
      }

      const [opts] = signCall;
      expect(opts.expiresOn.getTime()).toBeGreaterThanOrEqual(
        before + 60_000 - 1000
      );
      expect(opts.expiresOn.getTime()).toBeLessThanOrEqual(
        before + 60_000 + 5000
      );
    });

    test("responseContentDisposition forces signing even with publicBaseUrl set", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
        publicBaseUrl: "https://cdn.example.com",
      });

      const url = await adapter.url("a.txt", {
        responseContentDisposition: "attachment",
      });

      expect(url).toContain(`${BLOB_BASE}/a.txt?`);
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateBlobSASQueryParameters to have been called"
        );
      }

      const [opts] = signCall;
      expect(opts.contentDisposition).toBe("attachment");
    });

    test("responseContentType binds rsct and forces signing even with publicBaseUrl set", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
        publicBaseUrl: "https://cdn.example.com",
      });

      const url = await adapter.url("a.pdf", {
        responseContentDisposition: "inline",
        responseContentType: "application/pdf",
      });

      expect(url).toContain(`${BLOB_BASE}/a.pdf?`);
      expect(new URL(url).searchParams.get("rsct")).toBe("application/pdf");
      expect(new URL(url).searchParams.get("rscd")).toBe("inline");
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;
      expect(signCall?.[0].contentType).toBe("application/pdf");
    });

    test("TokenCredential mode binds responseContentType into the user delegation SAS", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      const url = await adapter.url("a.pdf", {
        responseContentType: "application/pdf",
      });

      expect(new URL(url).searchParams.get("rsct")).toBe("application/pdf");
      expect(new URL(url).searchParams.has("rscd")).toBe(false);
    });

    test("throws when no shared key is available (sas-only mode)", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=abc",
      });

      try {
        await adapter.url("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toMatch(/shared key/u);
      }
    });

    test("TokenCredential mode returns a user delegation SAS URL", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      const url = await adapter.url("a.txt", {
        responseContentDisposition: "attachment",
      });

      expect(url).toContain(`${BLOB_BASE}/a.txt?`);
      expect(url).toContain("sig=delegated");
      expect(url).toContain("sp=r");
      expect(url).toContain("rscd=attachment");
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);
      const [signCall] = generateUserDelegationSasUrlMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateUserDelegationSasUrl to have been called"
        );
      }

      const [, opts] = signCall;
      expect(opts.permissions.toString()).toBe("r");
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("TokenCredential mode reuses a cached user delegation key while valid", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      await adapter.url("a.txt", { expiresIn: 60 });
      await adapter.url("b.txt", { expiresIn: 60 });
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);
      expect(generateUserDelegationSasUrlMock).toHaveBeenCalledTimes(2);
    });

    test("TokenCredential mode reuses the cached key across default-expiry URLs", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      // Default expiry (no expiresIn) — the key's reuse window must extend
      // beyond the SAS expiry, otherwise every call refetches the key.
      await adapter.url("a.txt");
      await adapter.url("b.txt");
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);
      expect(generateUserDelegationSasUrlMock).toHaveBeenCalledTimes(2);
    });

    test("TokenCredential mode signs a batch of URLs with one key request", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      await Promise.all(["a.txt", "b.txt", "c.txt"].map((k) => adapter.url(k)));
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);

      const keys = generateUserDelegationSasUrlMock.mock.calls.map((c) => c[2]);
      expect(keys).toEqual(
        Array.from({ length: 3 }, () =>
          expect.objectContaining({ value: "delegation-key" })
        )
      );
    });

    test("TokenCredential mode asks for the key again after a shared request fails", async () => {
      getUserDelegationKeyMock.mockImplementationOnce(() =>
        Promise.reject(new Error("socket hang up"))
      );

      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      const failed = await Promise.allSettled([
        adapter.url("a.txt"),
        adapter.url("b.txt"),
      ]);

      expect(failed.map(({ status }) => status)).toEqual([
        "rejected",
        "rejected",
      ]);
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);

      await adapter.url("a.txt");
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(2);
    });

    test.each<
      [string, (adapter: AzureAdapter, signal: AbortSignal) => Promise<unknown>]
    >([
      ["url()", (adapter, signal) => adapter.url("a.txt", { signal })],
      [
        "signedUploadUrl()",
        (adapter, signal) =>
          adapter.signedUploadUrl("a.txt", { expiresIn: 60, signal }),
      ],
      [
        "copy()",
        (adapter, signal) => adapter.copy("a.txt", "b.txt", { signal }),
      ],
    ])(
      "TokenCredential mode asks for the key again once %s gives up on the request",
      async (_name, call) => {
        // A dead connection: the request neither answers nor fails.
        const { promise: hung } = Promise.withResolvers<never>();
        getUserDelegationKeyMock.mockImplementationOnce(() => hung);

        const adapter = azure({
          accountName: ACCOUNT,
          container: CONTAINER,
          credential: fakeCredential(),
        });

        const controller = new AbortController();
        void call(adapter, controller.signal);
        controller.abort();

        await adapter.url("a.txt");
        await adapter.url("b.txt");
        expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(2);
      },
      1000
    );

    test("TokenCredential mode can disable user delegation SAS signing", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
        useUserDelegationSas: false,
      });

      try {
        await adapter.url("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toMatch(/User Delegation/u);
      }
    });

    test("TokenCredential mode maps a user delegation key failure to a FilesError", async () => {
      getUserDelegationKeyMock.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("This request is not authorized"), {
            details: { errorCode: "AuthorizationPermissionMismatch" },
            statusCode: 403,
          })
        )
      );

      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      const rejection = await adapter.url("a.txt").catch((error) => error);
      expect(rejection).toBeInstanceOf(FilesError);
      expect((rejection as FilesError).code).toBe("Unauthorized");
    });

    test("TokenCredential mode throws for an expiresIn beyond the 7-day key cap", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      const rejection = await adapter
        .url("a.txt", { expiresIn: SEVEN_DAYS_S + 1 })
        .catch((error) => error);

      expect(rejection).toBeInstanceOf(FilesError);
      expect((rejection as FilesError).message).toMatch(/7-day/u);
      expect((rejection as FilesError).code).toBe("Invalid");
      expect(getUserDelegationKeyMock).not.toHaveBeenCalled();
      await expect(
        adapter.signedUploadUrl("a.txt", { expiresIn: SEVEN_DAYS_S + 1 })
      ).rejects.toThrow(/7-day/u);
    });

    test("TokenCredential mode never signs a SAS that outlives its delegation key", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      const before = Date.now();
      await adapter.url("a.txt", { expiresIn: SEVEN_DAYS_S });
      const [keyCall] = getUserDelegationKeyMock.mock.calls;
      const [signCall] = generateUserDelegationSasUrlMock.mock.calls;

      if (!(keyCall && signCall)) {
        throw new Error("expected a delegation key and a signed URL");
      }

      const [keyStartsOn, keyExpiresOn] = keyCall;
      const [, sasOpts] = signCall;
      // The key stays within Azure's 7-day limit…
      expect(
        keyExpiresOn.getTime() - keyStartsOn.getTime()
      ).toBeLessThanOrEqual(SEVEN_DAYS_S * 1000);
      // …and the SAS is clamped to it rather than outliving it.
      expect(sasOpts.expiresOn.getTime()).toBe(keyExpiresOn.getTime());
      expect(sasOpts.expiresOn.getTime()).toBeGreaterThan(
        before + SEVEN_DAYS_S * 1000 - 5 * 60 * 1000
      );
    });

    test("TokenCredential mode re-mints a key that can't cover a longer SAS", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
      });

      await adapter.url("a.txt", { expiresIn: 60 });
      await adapter.url("b.txt", { expiresIn: 2 * 24 * 60 * 60 });
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(2);
    });
  });

  describe("signing capabilities", () => {
    test("declares the static capabilities in every mode", () => {
      const { capabilities } = new Files({
        adapter: azure({ accountName: ACCOUNT, container: CONTAINER }),
      });

      expect(capabilities).toMatchObject({
        cacheControl: true,
        delimiter: "any",
        metadata: true,
        publicUrl: false,
        rangeRead: true,
        resumable: true,
        serverSideCopy: true,
        uploadProgress: true,
      });
    });

    test("publicUrl follows publicBaseUrl", () => {
      const withBase = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
          publicBaseUrl: "https://cdn.example.com",
        }),
      });

      expect(withBase.capabilities.publicUrl).toBe(true);
      expect(withBase.capabilities.signedUrl.supported).toBe(true);

      const anonymousWithBase = new Files({
        adapter: azure({
          accountName: ACCOUNT,
          container: CONTAINER,
          publicBaseUrl: "https://cdn.example.com",
        }),
      });

      expect(anonymousWithBase.capabilities.publicUrl).toBe(true);
      expect(anonymousWithBase.capabilities.signedUrl.supported).toBe(false);
    });

    test("shared-key mode signs with no expiry cap", () => {
      const { capabilities } = new Files({
        adapter: azure({
          accountKey: "k",
          accountName: ACCOUNT,
          container: CONTAINER,
        }),
      });

      expect(capabilities.signedUrl).toEqual({
        contentType: true,
        disposition: true,
        expiry: "exact",
        supported: true,
      });
      expect(capabilities.signedUpload).toEqual({
        contentType: false,
        maxSize: false,
        supported: true,
      });
    });

    test("user-delegation mode declares the 7-day cap", () => {
      const { capabilities } = new Files({
        adapter: azure({
          accountName: ACCOUNT,
          container: CONTAINER,
          credential: fakeCredential(),
        }),
      });

      expect(capabilities.signedUrl).toEqual({
        contentType: true,
        disposition: true,
        expiry: "exact",
        maxExpiresIn: SEVEN_DAYS_S,
        supported: true,
      });
      expect(capabilities.signedUpload).toEqual({
        contentType: false,
        maxExpiresIn: SEVEN_DAYS_S,
        maxSize: false,
        supported: true,
      });
    });

    test("modes with no signer report unsupported", () => {
      const sasOnly = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=abc",
      });

      const anonymous = azure({ accountName: ACCOUNT, container: CONTAINER });

      const tokenNoSas = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: fakeCredential(),
        useUserDelegationSas: false,
      });

      for (const adapter of [sasOnly, anonymous, tokenNoSas]) {
        const { capabilities } = new Files({ adapter });
        expect(capabilities.signedUrl).toEqual({
          contentType: false,
          disposition: false,
          expiry: "none",
          supported: false,
        });
        expect(capabilities.signedUpload).toEqual({
          contentType: false,
          maxSize: false,
          supported: false,
        });
      }
    });
  });

  describe("signedUploadUrl", () => {
    test("returns PUT URL with x-ms-blob-type header", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      const out = await adapter.signedUploadUrl("a.txt", { expiresIn: 60 });

      if (out.method !== "PUT") {
        throw new Error("expected PUT");
      }

      expect(out.url).toContain(`${BLOB_BASE}/a.txt?`);
      expect(out.headers?.["x-ms-blob-type"]).toBe("BlockBlob");
      const [signCall] = generateBlobSASQueryParametersMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateBlobSASQueryParameters to have been called"
        );
      }

      const [opts] = signCall;
      expect(opts.permissions.toString()).toBe("cw");
    });

    test("throws when contentType is set", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.signedUploadUrl("a.png", {
          contentType: "image/png",
          expiresIn: 60,
        });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toMatch(/contentType/u);
        expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
      }
    });

    test("TokenCredential mode signs upload URLs with a user delegation SAS", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        credential: {
          getToken: mock(() =>
            Promise.resolve({
              expiresOnTimestamp: Date.now() + 60_000,
              token: "t",
            })
          ),
        },
      });

      const out = await adapter.signedUploadUrl("a.png", {
        expiresIn: 60,
      });

      if (out.method !== "PUT") {
        throw new Error("expected PUT");
      }

      expect(out.url).toContain(`${BLOB_BASE}/a.png?`);
      expect(out.url).toContain("sig=delegated");
      expect(out.headers?.["x-ms-blob-type"]).toBe("BlockBlob");
      const [signCall] = generateUserDelegationSasUrlMock.mock.calls;

      if (!signCall) {
        throw new Error(
          "expected generateUserDelegationSasUrl to have been called"
        );
      }

      const [, opts] = signCall;
      expect(opts.permissions.toString()).toBe("cw");
      expect(getUserDelegationKeyMock).toHaveBeenCalledTimes(1);
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();
    });

    test("throws NotSupported when maxSize is set", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.signedUploadUrl("a.txt", {
          expiresIn: 60,
          maxSize: 1000,
        });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toMatch(/maxSize/u);
        expect((error as FilesError).code).toBe("Unsupported");
      }
    });

    test("throws on a positive minSize and accepts minSize: 0", async () => {
      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      // A SAS can't enforce a minimum size, so a positive floor fails closed.
      await expect(
        adapter.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1 })
      ).rejects.toThrow(/minSize/u);
      expect(generateBlobSASQueryParametersMock).not.toHaveBeenCalled();

      const out = await adapter.signedUploadUrl("a.txt", {
        expiresIn: 60,
        minSize: 0,
      });

      expect(out.method).toBe("PUT");
    });

    test("throws when no shared key is available", async () => {
      const adapter = azure({
        accountName: ACCOUNT,
        container: CONTAINER,
        sasToken: "?sig=abc",
      });

      try {
        await adapter.signedUploadUrl("a.txt", { expiresIn: 60 });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toMatch(/shared key/u);
      }
    });
  });

  describe("error mapping", () => {
    test("BlobNotFound maps to NotFound", () => {
      const err = mapAzureError(
        Object.assign(new Error("not here"), {
          details: { errorCode: "BlobNotFound" },
          statusCode: 404,
        })
      );

      expect(err.code).toBe("NotFound");
      expect(err.message).toBe("not here");
    });

    test("status 404 alone maps to NotFound", () => {
      const err = mapAzureError(
        Object.assign(new Error("missing"), { statusCode: 404 })
      );

      expect(err.code).toBe("NotFound");
    });

    test("AuthenticationFailed maps to Unauthorized", () => {
      const err = mapAzureError(
        Object.assign(new Error("bad sig"), {
          details: { errorCode: "AuthenticationFailed" },
          statusCode: 403,
        })
      );

      expect(err.code).toBe("Unauthorized");
    });

    test("AuthorizationFailure maps to Unauthorized", () => {
      const err = mapAzureError(
        Object.assign(new Error("denied"), {
          details: { errorCode: "AuthorizationFailure" },
          statusCode: 403,
        })
      );

      expect(err.code).toBe("Unauthorized");
    });

    test("status 401 maps to Unauthorized", () => {
      const err = mapAzureError(
        Object.assign(new Error("unauth"), { statusCode: 401 })
      );

      expect(err.code).toBe("Unauthorized");
    });

    test("BlobAlreadyExists maps to Conflict", () => {
      const err = mapAzureError(
        Object.assign(new Error("exists"), {
          details: { errorCode: "BlobAlreadyExists" },
          statusCode: 409,
        })
      );

      expect(err.code).toBe("Conflict");
    });

    test("ConditionNotMet (412) maps to Conflict", () => {
      const err = mapAzureError(
        Object.assign(new Error("precondition"), {
          details: { errorCode: "ConditionNotMet" },
          statusCode: 412,
        })
      );

      expect(err.code).toBe("Conflict");
    });

    test("status 500 maps to Provider", () => {
      const err = mapAzureError(
        Object.assign(new Error("oops"), { statusCode: 500 })
      );

      expect(err.code).toBe("Provider");
    });

    test("an existing FilesError passes through unchanged", () => {
      const original = new FilesError("Conflict", "already there", {
        original: true,
      });

      const out = mapAzureError(original);
      expect(out).toBe(original);
      expect(out.code).toBe("Conflict");
      expect(out.cause).toEqual({ original: true });
    });

    test("download error is wrapped as FilesError", async () => {
      downloadToBufferMock.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("not here"), {
            details: { errorCode: "BlobNotFound" },
            statusCode: 404,
          })
        )
      );

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.download("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("upload error is wrapped as FilesError", async () => {
      uploadDataMock.mockImplementationOnce(() =>
        Promise.reject(
          Object.assign(new Error("denied"), {
            details: { errorCode: "AuthorizationFailure" },
            statusCode: 403,
          })
        )
      );

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.upload("a.txt", "x");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("head error is wrapped as FilesError", async () => {
      getPropertiesMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("missing"), { statusCode: 404 }))
      );

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.head("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("delete error is wrapped as FilesError", async () => {
      deleteIfExistsMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { statusCode: 403 }))
      );

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.delete("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("copy error is wrapped as FilesError", async () => {
      syncCopyFromURLMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("nope"), { statusCode: 404 }))
      );

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.copy("a.txt", "b.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("list error is wrapped as FilesError", async () => {
      listBlobsFlatMock.mockImplementationOnce(() => ({
        byPage: () => ({
          next: () =>
            Promise.reject(
              Object.assign(new Error("boom"), { statusCode: 500 })
            ),
        }),
      }));

      const adapter = azure({
        accountKey: "k",
        accountName: ACCOUNT,
        container: CONTAINER,
      });

      try {
        await adapter.list();
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Provider");
      }
    });
  });

  describe("signal forwarding", () => {
    test("upload forwards the signal to uploadData", async () => {
      const { signal } = new AbortController();
      await makeFiles().upload("a.txt", "hello", { signal });
      expect(lastOptsOf(uploadDataMock)?.abortSignal).toBe(signal);
    });

    test("download forwards the signal to getProperties/downloadToBuffer", async () => {
      const { signal } = new AbortController();
      await makeFiles().download("a.txt", { signal });
      expect(lastOptsOf(getPropertiesMock)?.abortSignal).toBe(signal);
      expect(lastOptsOf(downloadToBufferMock)?.abortSignal).toBe(signal);
    });

    test("streaming download forwards the signal to download", async () => {
      const { signal } = new AbortController();
      await makeFiles().download("a.txt", { as: "stream", signal });
      expect(lastOptsOf(downloadMock)?.abortSignal).toBe(signal);
    });

    test("head forwards the signal to getProperties", async () => {
      const { signal } = new AbortController();
      await makeFiles().head("a.txt", { signal });
      expect(lastOptsOf(getPropertiesMock)?.abortSignal).toBe(signal);
    });

    test("delete forwards the signal to deleteIfExists", async () => {
      const { signal } = new AbortController();
      await makeFiles().delete("a.txt", { signal });
      expect(lastOptsOf(deleteIfExistsMock)?.abortSignal).toBe(signal);
    });

    test("exists forwards the signal to exists", async () => {
      const { signal } = new AbortController();
      await makeFiles().exists("a.txt", { signal });
      expect(lastOptsOf(existsMock)?.abortSignal).toBe(signal);
    });

    test("copy forwards the signal to syncCopyFromURL", async () => {
      const { signal } = new AbortController();
      await makeFiles().copy("a.txt", "b.txt", { signal });
      expect(lastOptsOf(syncCopyFromURLMock)?.abortSignal).toBe(signal);
    });

    test("list forwards the signal to listBlobsFlat", async () => {
      const { signal } = new AbortController();
      await makeFiles().list({ signal });
      expect(
        (listBlobsFlatMock.lastOpts as { abortSignal?: AbortSignal })
          ?.abortSignal
      ).toBe(signal);
    });
  });
});

// The IDs of an upload whose token has no `uploadId`, as older versions saved it.
const azureBlockId = (n: number): string =>
  Buffer.from(`fls-${String(n).padStart(8, "0")}`).toString("base64");

const resumableAdapter = () =>
  azure({ accountKey: "k", accountName: ACCOUNT, container: CONTAINER });

describe("azure resumable uploads", () => {
  const blockId = azureBlockId;

  test("fresh upload stages blocks and commits them in order", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    const control = new UploadControl();

    const result = await files.upload("big.bin", new Uint8Array(12), {
      control,
      multipart: { partSize: 4 },
    });

    expect(result.etag).toBe("etag-committed");
    expect(control.status).toBe("completed");
    const staged = stageBlockMock.mock.calls.map(([id]) => id).toSorted();
    expect(new Set(staged).size).toBe(3);
    const [committed] = commitBlockListMock.mock.calls.at(-1) ?? [];
    expect(committed).toEqual(staged);
    expect(control.session?.provider).toBe("azure");
  });

  test("a resume keeps its own blocks and none an abandoned upload staged", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const stagedBy = async (control: UploadControl) => {
      stageBlockMock.mockClear();
      await files.upload("big.bin", new Uint8Array(12), {
        control,
        multipart: { partSize: 4 },
      });

      return stageBlockMock.mock.calls.map(([name]) => ({ name, size: 4 }));
    };

    const abandoned = await stagedBy(new UploadControl());
    const control = new UploadControl();
    const own = await stagedBy(control);

    // Azure lists both uploads' blocks, all the same size.
    getBlockListMock.mockImplementation(() =>
      Promise.resolve({
        uncommittedBlocks: [...abandoned, ...own.slice(0, 1)],
      })
    );

    // Saved and loaded in between, as a caller would.
    const saved = JSON.stringify(control.toJSON());
    await stagedBy(UploadControl.from(JSON.parse(saved)));
    expect(stageBlockMock).toHaveBeenCalledTimes(2);
    const [committed] = commitBlockListMock.mock.calls.at(-1) ?? [];
    expect(committed).toEqual(own.map(({ name }) => name).toSorted());
  });

  test("block IDs are as long as the ones the Azure SDK's own uploads stage", async () => {
    // Azure refuses a block whose ID differs in length from the blocks already
    // staged on the blob, and a streamed upload stages 64-character IDs.
    await new Files({ adapter: resumableAdapter() }).upload(
      "big.bin",
      new Uint8Array(12),
      { control: new UploadControl(), multipart: { partSize: 4 } }
    );

    const lengths = stageBlockMock.mock.calls.map(([id]) => id.length);
    expect(lengths).toEqual([64, 64, 64]);
  });

  test("resume stages only blocks not already uncommitted", async () => {
    getBlockListMock.mockImplementation(() =>
      Promise.resolve({
        uncommittedBlocks: [
          { name: blockId(1), size: 4 },
          // A block from another writer is ignored — it doesn't decode.
          { name: Buffer.from("other").toString("base64"), size: 9 },
        ],
      })
    );
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "big.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    const result = await files.upload("big.bin", new Uint8Array(12), {
      control: UploadControl.from(token),
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    // Block 1 already staged → only blocks 2 and 3 staged on resume.
    expect(stageBlockMock).toHaveBeenCalledTimes(2);
  });

  test("resume skips staged blocks with no name or a non-positive part number", async () => {
    getBlockListMock.mockImplementation(() =>
      Promise.resolve({
        uncommittedBlocks: [
          { name: blockId(1), size: 4 },
          { name: undefined, size: 4 },
          { name: Buffer.from("fls-00000000").toString("base64"), size: 4 },
          { name: Buffer.from("fls-notanumber").toString("base64"), size: 4 },
        ],
      } as unknown as { uncommittedBlocks: { name: string; size: number }[] })
    );
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "big.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    await files.upload("big.bin", new Uint8Array(12), {
      control: UploadControl.from(token),
      multipart: { partSize: 4 },
    });
    // Only block 1 decodes, so blocks 2 and 3 are staged.
    expect(stageBlockMock).toHaveBeenCalledTimes(2);
  });

  test("resume never commits stale blocks an abandoned upload left behind", async () => {
    // An earlier, larger upload to the same blob was abandoned (discard is a
    // no-op), so its uncommitted blocks 3–5 are still listed alongside this
    // session's block 1. Only blocks this body produces may be committed.
    getBlockListMock.mockImplementation(() =>
      Promise.resolve({
        uncommittedBlocks: [
          { name: blockId(1), size: 4 },
          { name: blockId(3), size: 4 },
          { name: blockId(4), size: 4 },
          { name: blockId(5), size: 4 },
        ],
      })
    );
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "big.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    const result = await files.upload("big.bin", new Uint8Array(10), {
      control: UploadControl.from(token),
      multipart: { partSize: 4 },
    });

    // Block 2 is new; block 3 is re-staged, since this body's last block is
    // 2 bytes, not the stale 4; blocks 4 and 5 are never committed.
    expect(stageBlockMock).toHaveBeenCalledTimes(2);
    const [committed] = commitBlockListMock.mock.calls.at(-1) ?? [];
    expect(committed).toEqual([blockId(1), blockId(2), blockId(3)]);
    expect(result.size).toBe(10);
  });

  test("resume before any block landed treats GetBlockList 404 as an empty session", async () => {
    // No committed or uncommitted blocks yet → Azure has no blob to list and
    // answers 404 BlobNotFound. A pause/persist before the first chunk must
    // still resume cleanly.
    getBlockListMock.mockImplementation(() =>
      Promise.reject(
        Object.assign(new Error("The specified blob does not exist."), {
          details: { errorCode: "BlobNotFound" },
          statusCode: 404,
        })
      )
    );
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "big.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    const result = await files.upload("big.bin", new Uint8Array(12), {
      control: UploadControl.from(token),
      multipart: { partSize: 4 },
    });

    expect(result.size).toBe(12);
    expect(stageBlockMock).toHaveBeenCalledTimes(3);
  });

  test("a stageBlock failure rejects the upload", async () => {
    stageBlockMock.mockImplementation(() =>
      Promise.reject(new Error("stage boom"))
    );
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("big.bin", new Uint8Array(12), {
        control: new UploadControl(),
        multipart: { partSize: 4 },
        retries: 0,
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a commitBlockList failure rejects the upload", async () => {
    commitBlockListMock.mockImplementation(() =>
      Promise.reject(new Error("commit boom"))
    );
    const files = new Files({ adapter: resumableAdapter() });
    await expect(
      files.upload("big.bin", new Uint8Array(8), {
        control: new UploadControl(),
        multipart: { partSize: 4 },
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("a getBlockList failure rejects a resume", async () => {
    getBlockListMock.mockImplementation(() =>
      Promise.reject(new Error("list boom"))
    );
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "big.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    await expect(
      files.upload("big.bin", new Uint8Array(8), {
        control: UploadControl.from(token),
        multipart: { partSize: 4 },
        retries: 0,
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("abort stops staging (discard is a no-op)", async () => {
    const files = new Files({ adapter: resumableAdapter() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab.bin", new Uint8Array(12), {
      control,
      multipart: { concurrency: 1, partSize: 4 },
      onProgress: ({ loaded }) => {
        if (loaded >= 4 && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(control.status).toBe("aborted");
  });

  test("resuming a non-azure token throws", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const token = {
      bucket: CONTAINER,
      key: "big.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/Cannot resume a gcs/u),
    });
  });

  test("resuming a mismatched container/blob throws", async () => {
    const files = new Files({ adapter: resumableAdapter() });

    const token: ResumableUploadSession = {
      blob: "other.bin",
      blockSize: 4,
      container: CONTAINER,
      contentType: "application/octet-stream",
      provider: "azure",
    };

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/does not match/u);
  });
});
