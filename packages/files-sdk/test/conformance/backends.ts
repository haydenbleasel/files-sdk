/**
 * How to open each adapter over an in-memory or on-disk store. The S3 family
 * runs its real client (the AWS SDK, aws4fetch, or Bun's own) against one local
 * HTTP server, so what's tested is what goes over the wire.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { bunS3 } from "../../src/bun-s3/index.js";
import { PROVIDERS as CLI_PROVIDERS } from "../../src/cli/registry.js";
import type { ProviderOpts } from "../../src/cli/registry.js";
import { fs } from "../../src/fs/index.js";
import { ftp } from "../../src/ftp/index.js";
import { Files } from "../../src/index.js";
import type { Adapter } from "../../src/index.js";
import { memory } from "../../src/memory/index.js";
import { minio } from "../../src/minio/index.js";
import { r2 } from "../../src/r2/index.js";
import { rustfs } from "../../src/rustfs/index.js";
import { s3Fetch } from "../../src/s3-fetch/index.js";
import { sftp } from "../../src/sftp/index.js";
import { webdav } from "../../src/webdav/index.js";
import { makeFakeFtpServer } from "../fake-ftp-server.js";
import { fakeBinding } from "../fake-r2-binding.js";
import { makeFakeS3 } from "../fake-s3-server.js";
import { makeFakeSftpServer } from "../fake-sftp-server.js";
import { makeFakeWebdavServer } from "../fake-webdav-server.js";
import type { Backend, ConformanceTarget } from "./suite.js";

const BUCKET = "bucket";

const CREDENTIALS = {
  accessKeyId: "AKIAEXAMPLEEXAMPLE00",
  secretAccessKey: "example-secret-access-key-0000000000000",
};

/**
 * Fails unless `adapter` signs URLs for the local server: an adapter that
 * ignored `endpoint` would send these requests to the real provider.
 */
const assertLocal = async (
  adapter: Adapter,
  endpoint: string
): Promise<void> => {
  const url = await adapter.url("probe", { expiresIn: 60 });

  if (!url.startsWith(`${endpoint}/`)) {
    throw new Error(
      `${adapter.name} would leave this machine: ${new URL(url).origin}`
    );
  }
};

const over = (adapter: Adapter): Backend => ({
  files: new Files({ adapter, retries: 0 }),
});

let s3 = makeFakeS3(BUCKET);

const answer = async (
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> => {
  const { headers, method = "GET", url = "/" } = request;
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  const result = await s3.fetchImpl(
    new Request(new URL(url, "http://127.0.0.1"), {
      headers: Object.entries(headers).map(([name, value]) => [
        name,
        String(value),
      ]),
      method,
      ...(method !== "GET" &&
        method !== "HEAD" && { body: Buffer.concat(chunks) }),
    }),
    url.split("?")[0]
  );

  response.writeHead(result.status, Object.fromEntries(result.headers));
  response.end(Buffer.from(await result.arrayBuffer()));
};

/**
 * The local S3 endpoint. One server answers for every S3 backend, over whichever
 * store was opened last. It is a `node:http` server because that hands over the
 * path as sent, where `Bun.serve` has already resolved its `..` segments.
 */
let listening: Promise<string> | undefined;

const s3Endpoint = (): Promise<string> => {
  // oxlint-disable-next-line promise/avoid-new -- `listen` is callback-shaped
  listening ??= new Promise((resolve) => {
    const server = createServer((request, response) => {
      // A client that hangs up mid-request leaves nobody to answer.
      answer(request, response).catch(() => response.destroy());
    });

    server.listen(0, "127.0.0.1", () => {
      server.unref();
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  });

  return listening;
};

const overS3 =
  (
    build: (endpoint: string) => Adapter | Promise<Adapter>
  ): ConformanceTarget["open"] =>
  async () => {
    const endpoint = await s3Endpoint();
    const adapter = await build(endpoint);
    await assertLocal(adapter, endpoint);
    s3 = makeFakeS3(BUCKET);

    return over(adapter);
  };

/** An S3-compatible provider, built the way the CLI builds it. */
const s3Provider = (slug: string, extra?: ProviderOpts): ConformanceTarget => ({
  open: overS3((endpoint) => {
    const registration = CLI_PROVIDERS[slug];

    if (!registration) {
      throw new Error(`"${slug}" is not in the CLI registry`);
    }

    return registration.load({
      ...CREDENTIALS,
      bucket: BUCKET,
      endpoint,
      forcePathStyle: true,
      region: "us-east-1",
      ...extra,
    });
  }),
});

const S3_PROVIDERS = [
  "akamai",
  "alibaba",
  "backblaze-b2",
  "digitalocean-spaces",
  "exoscale",
  "filebase",
  "hetzner",
  "ibm-cos",
  "idrive-e2",
  "minio",
  "neon",
  "ovhcloud",
  "railway",
  "rustfs",
  "s3",
  "scaleway",
  "storj",
  "tencent",
  "tigris",
  "vultr",
  "wasabi",
  "yandex",
];

const fetchOptions = (endpoint: string) => ({
  ...CREDENTIALS,
  bucket: BUCKET,
  client: "fetch" as const,
  endpoint,
});

const ONE_PATH = "both spellings are the same path";

// Some layers tidy a path, so two keys name one file. The suite still checks
// that moving a file between the two never loses it.
const TIDIED_PATHS = {
  'never confuses "/a.txt" with "a.txt"': ONE_PATH,
  'never confuses "a/./b.txt" with "a/b.txt"': ONE_PATH,
  'never confuses "a//b.txt" with "a/b.txt"': ONE_PATH,
};

const NO_STORED_TYPE = {
  "stores the content type exactly as given":
    "the server stores no type, so it is inferred from the key's extension",
};

/**
 * Every backend under test. The name is a provider slug, with a suffix in
 * parentheses where one adapter has more than one engine.
 */
export const TARGETS = new Map<string, ConformanceTarget>([
  ...S3_PROVIDERS.map((slug) => [slug, s3Provider(slug)] as const),
  ["oracle-cloud", s3Provider("oracle-cloud", { extra: { namespace: "ns" } })],
  ["r2", s3Provider("r2", { accountId: "0".repeat(32) })],
  ["r2 (fetch)", { open: overS3((endpoint) => r2(fetchOptions(endpoint))) }],
  [
    "r2 (binding)",
    { open: () => over(r2({ binding: fakeBinding().bucket as never })) },
  ],
  [
    "minio (fetch)",
    { open: overS3((endpoint) => minio(fetchOptions(endpoint))) },
  ],
  [
    "rustfs (fetch)",
    { open: overS3((endpoint) => rustfs(fetchOptions(endpoint))) },
  ],
  [
    "s3-fetch",
    {
      open: overS3((endpoint) =>
        s3Fetch({
          bucket: BUCKET,
          ...CREDENTIALS,
          endpoint,
          forcePathStyle: true,
          region: "us-east-1",
        })
      ),
    },
  ],
  [
    "bun-s3",
    {
      open: overS3((endpoint) =>
        bunS3({ ...CREDENTIALS, bucket: BUCKET, endpoint, region: "us-east-1" })
      ),
      knownGaps: {
        "stores the content type exactly as given":
          "Bun's S3 client appends ;charset=utf-8 to JSON and text types",
      },
    },
  ],
  ["memory", { open: () => over(memory()) }],
  [
    "fs",
    {
      knownGaps: {
        'never confuses "a/../b.txt" with "b.txt"': ONE_PATH,
        'never confuses "a/./b.txt" with "a/b.txt"': ONE_PATH,
        'never confuses "a//b.txt" with "a/b.txt"': ONE_PATH,
      },
      open: async () => {
        const root = await mkdtemp(path.join(tmpdir(), "files-sdk-conform-"));

        return {
          ...over(fs({ root })),
          dispose: () => rm(root, { force: true, recursive: true }),
        };
      },
    },
  ],
  [
    "ftp",
    {
      knownGaps: { ...TIDIED_PATHS, ...NO_STORED_TYPE },
      open: () => over(ftp({ client: makeFakeFtpServer().connect() })),
    },
  ],
  [
    "sftp",
    {
      knownGaps: { ...TIDIED_PATHS, ...NO_STORED_TYPE },
      open: () => over(sftp({ client: makeFakeSftpServer().connect() })),
    },
  ],
  [
    "webdav",
    {
      knownGaps: TIDIED_PATHS,
      open: () => over(webdav({ client: makeFakeWebdavServer().connect() })),
    },
  ],
]);

const CANNED =
  "its tests mock single SDK calls; the suite needs a fake that stores objects";

const MODULE_FAKE =
  "its fake stores objects but is wired into its test file; move it to test/fake-*.ts";

/** Adapters the suite doesn't cover yet, and what it would take. */
export const PENDING = new Map<string, string>([
  ["appwrite", CANNED],
  [
    "archil",
    "it has no endpoint option, so it can't be pointed at a local server",
  ],
  ["azure", CANNED],
  ["box", MODULE_FAKE],
  ["bunny-storage", CANNED],
  ["cloudinary", CANNED],
  ["convex", "keys are ids that storage assigns, so most checks don't apply"],
  ["dropbox", MODULE_FAKE],
  ["firebase-storage", CANNED],
  ["gcs", CANNED],
  ["google-drive", MODULE_FAKE],
  ["netlify-blobs", MODULE_FAKE],
  ["onedrive", MODULE_FAKE],
  ["pocketbase", MODULE_FAKE],
  ["sharepoint", MODULE_FAKE],
  ["supabase", CANNED],
  ["uploadthing", CANNED],
  ["vercel-blob", CANNED],
]);
