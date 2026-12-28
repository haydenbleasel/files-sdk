/**
 * How to open each adapter over an in-memory or on-disk store. The S3 family
 * runs its real client (the AWS SDK, aws4fetch, or Bun's own) against one local
 * HTTP server, so what's tested is what goes over the wire. The others get an
 * injected client, and fetch any download URL it hands them from that server.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";

import { Storage } from "@google-cloud/storage";

import { azure } from "../../src/azure/index.js";
import { box } from "../../src/box/index.js";
import { bunS3 } from "../../src/bun-s3/index.js";
import { bunnyStorage } from "../../src/bunny-storage/index.js";
import { PROVIDERS as CLI_PROVIDERS } from "../../src/cli/registry.js";
import type { ProviderOpts } from "../../src/cli/registry.js";
import { dropbox } from "../../src/dropbox/index.js";
import { firebaseStorage } from "../../src/firebase-storage/index.js";
import { fs } from "../../src/fs/index.js";
import { ftp } from "../../src/ftp/index.js";
import { garage } from "../../src/garage/index.js";
import { gcs } from "../../src/gcs/index.js";
import { googleDrive } from "../../src/google-drive/index.js";
import { Files } from "../../src/index.js";
import type { Adapter } from "../../src/index.js";
import { memory } from "../../src/memory/index.js";
import { minio } from "../../src/minio/index.js";
import { netlifyBlobs } from "../../src/netlify-blobs/index.js";
import { onedrive } from "../../src/onedrive/index.js";
import { pocketbase } from "../../src/pocketbase/index.js";
import { r2 } from "../../src/r2/index.js";
import { rustfs } from "../../src/rustfs/index.js";
import { s3Fetch } from "../../src/s3-fetch/index.js";
import { seaweedfs } from "../../src/seaweedfs/index.js";
import { sftp } from "../../src/sftp/index.js";
import { sharepoint } from "../../src/sharepoint/index.js";
import { supabase } from "../../src/supabase/index.js";
import { vercelBlob } from "../../src/vercel-blob/index.js";
import { webdav } from "../../src/webdav/index.js";
import { makeFakeAzure } from "../fake-azure-server.js";
import { makeFakeBox } from "../fake-box.js";
import { BUNNY_HOST, makeFakeBunny } from "../fake-bunny-server.js";
import { makeFakeDropbox } from "../fake-dropbox.js";
import { makeFakeFtpServer } from "../fake-ftp-server.js";
import { makeFakeGcs } from "../fake-gcs-server.js";
import { makeFakeGoogleDrive } from "../fake-google-drive.js";
import { makeFakeGraph } from "../fake-graph.js";
import { makeFakeNetlifyStore } from "../fake-netlify-blobs.js";
import { makeFakePocketBase } from "../fake-pocketbase.js";
import { fakeBinding } from "../fake-r2-binding.js";
import { makeFakeS3 } from "../fake-s3-server.js";
import { makeFakeSftpServer } from "../fake-sftp-server.js";
import { makeFakeSupabase } from "../fake-supabase-server.js";
import { makeFakeVercelBlob } from "../fake-vercel-blob-server.js";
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

/** Answers the local server's requests. `path` is the path as sent. */
type Serve = (request: Request, path?: string) => Promise<Response>;

let serve: Serve = makeFakeS3(BUCKET).fetchImpl;

const answer = async (
  request: IncomingMessage,
  response: ServerResponse
): Promise<void> => {
  const { headers, method = "GET", url = "/" } = request;
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }

  const result = await serve(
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
 * The local server's origin. One server answers for every backend, over whichever
 * store was opened last. It is a `node:http` server because that hands over the
 * path as sent, where `Bun.serve` has already resolved its `..` segments.
 */
let listening: Promise<string> | undefined;

const localOrigin = (): Promise<string> => {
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
    const endpoint = await localOrigin();
    const adapter = await build(endpoint);
    await assertLocal(adapter, endpoint);
    serve = makeFakeS3(BUCKET).fetchImpl;

    return over(adapter);
  };

/** An adapter over an injected client whose download URLs need a host. */
const overFake =
  <Fake extends { fetchImpl: Serve }>(
    make: (origin: string) => Fake,
    build: (fake: Fake) => Adapter
  ): ConformanceTarget["open"] =>
  async () => {
    const fake = make(await localOrigin());
    serve = fake.fetchImpl;

    return over(build(fake));
  };

/** An adapter whose own client talks to a fake of its service. */
const overService =
  <Fake extends { fetchImpl: Serve }>(
    make: (origin: string) => Fake,
    build: (origin: string) => Adapter
  ): ConformanceTarget["open"] =>
  async () => {
    const origin = await localOrigin();
    serve = make(origin).fetchImpl;

    return over(build(origin));
  };

/** Runs `build` with env vars set, then puts back what was there. */
export const withEnv = <T>(env: Record<string, string>, build: () => T): T => {
  const saved = Object.keys(env).map((name) => [name, process.env[name]]);
  Object.assign(process.env, env);

  try {
    return build();
  } finally {
    for (const [name = "", value] of saved) {
      if (value === undefined) {
        Reflect.deleteProperty(process.env, name);
      } else {
        process.env[name] = value;
      }
    }
  }
};

/**
 * Vercel's client reads its API URL on every call, so the variable has to stay
 * set for as long as the backend is open.
 */
const vercelBlobTarget = (access: "private" | "public"): ConformanceTarget => ({
  open: async () => {
    const origin = await localOrigin();
    const saved = process.env.VERCEL_BLOB_API_URL;
    process.env.VERCEL_BLOB_API_URL = origin;
    serve = makeFakeVercelBlob(origin).fetchImpl;

    return {
      ...over(vercelBlob({ access, token: "vercel_blob_rw_store_secret" })),
      dispose: () => {
        if (saved === undefined) {
          delete process.env.VERCEL_BLOB_API_URL;
        } else {
          process.env.VERCEL_BLOB_API_URL = saved;
        }
      },
    };
  },
});

/** Bunny's client has its hosts built in, so requests to them are rerouted. */
const openBunny = (): Backend => {
  const fake = makeFakeBunny();
  const network = globalThis.fetch;

  globalThis.fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);

      return new URL(request.url).hostname === BUNNY_HOST
        ? await fake.fetchImpl(request)
        : await network(request);
    },
    network
  );

  return {
    ...over(bunnyStorage({ accessKey: "key", region: "de", zone: "zone" })),
    dispose: () => {
      globalThis.fetch = network;
    },
    keys: () => [...fake.store.objects.keys()],
  };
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
  "coreweave",
  "digitalocean-spaces",
  "exoscale",
  "filebase",
  "garage",
  "hetzner",
  "ibm-cos",
  "idrive-e2",
  "minio",
  "nebius",
  "neon",
  "ovhcloud",
  "railway",
  "rustfs",
  "s3",
  "scaleway",
  "seaweedfs",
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

/**
 * `netlifyBlobs()` takes no client, so every method of the store it built is
 * replaced with the fake's.
 */
const netlifyOverFake = (): Adapter => {
  const adapter = netlifyBlobs({
    name: "store",
    siteID: "site",
    token: "token",
  });

  Object.assign(adapter.raw, makeFakeNetlifyStore().store);

  return adapter;
};

const ONE_PATH = "both spellings are the same path";

// Some layers tidy a path, so two keys name one file. The suite still checks
// that moving a file between the two never loses it.
const LEADING_SLASH = {
  'never confuses "/a.txt" with "a.txt"': ONE_PATH,
};

const EMPTY_SEGMENTS = {
  ...LEADING_SLASH,
  'never confuses "a//b.txt" with "a/b.txt"': ONE_PATH,
};

const TIDIED_PATHS = {
  ...EMPTY_SEGMENTS,
  'never confuses "a/./b.txt" with "a/b.txt"': ONE_PATH,
};

const LISTS_ONE_FOLDER = {
  "pages through a listing without gaps or repeats":
    "list() reads one folder and doesn't recurse, as documented",
};

const NO_STORED_TYPE = {
  "stores the content type exactly as given":
    "the server stores no type, so it is inferred from the key's extension",
};

export const BACKSLASHES = {
  'never confuses "a\\\\b.txt" with "a/b.txt"':
    "Azure stores a backslash in a blob name as a slash",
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
    {
      // `put()` takes no signal, and accepts only a stream whose length it
      // knows: the caller's own, not one that wraps it to end it early.
      limits: { noSourceCancel: true },
      open: () => over(r2({ binding: fakeBinding().bucket as never })),
    },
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
    "garage (fetch)",
    { open: overS3((endpoint) => garage(fetchOptions(endpoint))) },
  ],
  [
    "seaweedfs (fetch)",
    { open: overS3((endpoint) => seaweedfs(fetchOptions(endpoint))) },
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
        "bulk-deletes only the objects it names": ONE_PATH,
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
  [
    "box",
    {
      knownGaps: {
        ...EMPTY_SEGMENTS,
        ...LISTS_ONE_FOLDER,
        ...NO_STORED_TYPE,
      },
      limits: { listsOneFolder: true },
      open: overFake(makeFakeBox, ({ client }) => box({ client })),
    },
  ],
  [
    "dropbox",
    {
      knownGaps: { ...LEADING_SLASH, ...NO_STORED_TYPE },
      open: overFake(makeFakeDropbox, ({ client }) => dropbox({ client })),
    },
  ],
  [
    "google-drive",
    {
      open: () =>
        over(
          googleDrive({
            client: makeFakeGoogleDrive().client as never,
            rootFolderId: "root",
          })
        ),
    },
  ],
  [
    "netlify-blobs",
    { limits: { noListSizes: true }, open: () => over(netlifyOverFake()) },
  ],
  [
    "onedrive",
    {
      knownGaps: { ...EMPTY_SEGMENTS, ...LISTS_ONE_FOLDER },
      limits: { listsOneFolder: true },
      open: overFake(makeFakeGraph, ({ client }) => onedrive({ client })),
    },
  ],
  [
    "pocketbase",
    {
      limits: { noHeadDetails: true, noListSizes: true },
      open: overFake(makeFakePocketBase, ({ clientOver, handlers }) => {
        const Client = clientOver(handlers);

        return pocketbase({ client: new Client(), collection: "files" });
      }),
    },
  ],
  [
    "sharepoint",
    {
      knownGaps: { ...EMPTY_SEGMENTS, ...LISTS_ONE_FOLDER },
      limits: { listsOneFolder: true },
      open: overFake(makeFakeGraph, ({ client }) =>
        sharepoint({ client, driveId: "drive" })
      ),
    },
  ],
  [
    "azure",
    {
      knownGaps: BACKSLASHES,
      open: overService(makeFakeAzure, (origin) =>
        azure({
          accountKey: Buffer.from("key").toString("base64"),
          accountName: "account",
          container: BUCKET,
          endpoint: `${origin}/account`,
        })
      ),
    },
  ],
  [
    "bunny-storage",
    {
      knownGaps: {
        ...EMPTY_SEGMENTS,
        "lists by key prefix, not by folder":
          "list() reads one folder, as documented",
        "pages through a listing without gaps or repeats":
          "list() reads one folder, as documented",
      },
      open: openBunny,
    },
  ],
  [
    "firebase-storage",
    {
      open: overService(makeFakeGcs, (origin) =>
        firebaseStorage({
          app: new Storage({
            apiEndpoint: origin,
            projectId: "project",
          }).bucket(BUCKET),
        })
      ),
    },
  ],
  [
    "gcs",
    {
      open: overService(makeFakeGcs, (origin) =>
        withEnv({ STORAGE_EMULATOR_HOST: origin }, () =>
          gcs({ bucket: BUCKET, projectId: "project" })
        )
      ),
    },
  ],
  [
    "supabase",
    {
      knownGaps: LEADING_SLASH,
      open: overService(makeFakeSupabase, (origin) =>
        supabase({ bucket: BUCKET, key: "key", url: origin })
      ),
    },
  ],
  ["vercel-blob", vercelBlobTarget("public")],
  ["vercel-blob (private)", vercelBlobTarget("private")],
]);

const CANNED =
  "its tests mock single SDK calls; the suite needs a fake that stores objects";

/** Adapters the suite doesn't cover yet, and what it would take. */
export const PENDING = new Map<string, string>([
  [
    "appwrite",
    "keys are file ids of up to 36 characters with no slash, so most checks don't apply",
  ],
  [
    "archil",
    "it has no endpoint option, so it can't be pointed at a local server",
  ],
  ["cloudinary", CANNED],
  ["convex", "keys are ids that storage assigns, so most checks don't apply"],
  ["uploadthing", CANNED],
]);
