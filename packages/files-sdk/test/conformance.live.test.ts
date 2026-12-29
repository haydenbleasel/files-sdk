/**
 * The conformance suite against real servers, which is what checks that the
 * fakes in `conformance/backends.ts` behave like the service they stand for.
 *
 * Skipped unless `LIVE_TESTS=1` and the server's URL is set. Each check gets a
 * bucket of its own, so these run against emulators, never a real account:
 *
 *   MINIO_EMULATOR_URL=http://127.0.0.1:9000    minio server <dir>
 *   RUSTFS_EMULATOR_URL=http://127.0.0.1:9100   rustfs server --address 127.0.0.1:9100 --access-key minioadmin --secret-key minioadmin <dir>
 *   GARAGE_EMULATOR_URL=http://127.0.0.1:3900   garage server --single-node --default-bucket (see emulators.yml for its config and key)
 *   SEAWEEDFS_EMULATOR_URL=http://127.0.0.1:8333 AWS_ACCESS_KEY_ID=minioadmin AWS_SECRET_ACCESS_KEY=minioadmin weed mini -dir=<dir>
 *   AZURITE_EMULATOR_URL=http://127.0.0.1:10000 bunx azurite-blob --inMemoryPersistence --skipApiVersionCheck
 *   GCS_EMULATOR_URL=http://127.0.0.1:4443      fake-gcs-server -scheme http -backend memory
 */
import { describe, test } from "bun:test";

import { CreateBucketCommand, S3Client } from "@aws-sdk/client-s3";
import { BlobServiceClient } from "@azure/storage-blob";
import { Storage } from "@google-cloud/storage";

import { azure } from "../src/azure/index.js";
import { firebaseStorage } from "../src/firebase-storage/index.js";
import { garage } from "../src/garage/index.js";
import { gcs } from "../src/gcs/index.js";
import { Files } from "../src/index.js";
import { minio } from "../src/minio/index.js";
import { rustfs } from "../src/rustfs/index.js";
import { seaweedfs } from "../src/seaweedfs/index.js";
import { BACKSLASHES, withEnv } from "./conformance/backends.js";
import { describeAdapter } from "./conformance/suite.js";
import type { Backend, ConformanceTarget } from "./conformance/suite.js";
import { liveEnabled } from "./live-helper.js";

/** Azurite's published development account. It opens nothing else. */
const AZURITE_ACCOUNT = "devstoreaccount1";

const AZURITE_KEY =
  "Eby8vdM02xNOcqFlqUwJPLlmEtlCDXJ1OUzFT50uSRZ6IFsuFq2UVErCz4I6tq/K1SZFPTOtr/KBHBeksoGMGw==";

const newBucket = (): string => `conform-${crypto.randomUUID()}`;

interface S3Server {
  adapter: typeof garage | typeof minio | typeof rustfs | typeof seaweedfs;
  credentials: { accessKeyId: string; secretAccessKey: string };
  region: string;
}

const MINIO_ADMIN = {
  accessKeyId: process.env.S3_EMULATOR_USER ?? "minioadmin",
  secretAccessKey: process.env.S3_EMULATOR_PASSWORD ?? "minioadmin",
};

/** Garage only takes keys in its own format. This one opens nothing else. */
const GARAGE_KEY = {
  accessKeyId: "GK000000000000000000000001",
  secretAccessKey: "1".padStart(64, "0"),
};

/** The self-hosted S3 servers, whose adapters take the same options. */
const openS3Server =
  ({ adapter, credentials, region }: S3Server, client: "aws-sdk" | "fetch") =>
  async (endpoint: string): Promise<Backend> => {
    const bucket = newBucket();

    const admin = new S3Client({
      credentials,
      endpoint,
      forcePathStyle: true,
      region,
    });

    await admin.send(new CreateBucketCommand({ Bucket: bucket }));
    admin.destroy();

    return {
      files: new Files({
        adapter: adapter({ ...credentials, bucket, client, endpoint }),
      }),
    };
  };

const openAzurite = async (url: string): Promise<Backend> => {
  const endpoint = `${url}/${AZURITE_ACCOUNT}`;
  const container = newBucket();

  await BlobServiceClient.fromConnectionString(
    `DefaultEndpointsProtocol=http;AccountName=${AZURITE_ACCOUNT};AccountKey=${AZURITE_KEY};BlobEndpoint=${endpoint};`
  ).createContainer(container);

  return {
    files: new Files({
      adapter: azure({
        accountKey: AZURITE_KEY,
        accountName: AZURITE_ACCOUNT,
        container,
        endpoint,
      }),
    }),
  };
};

const GCS_PROJECT = "conformance";

const createGcsBucket = async (apiEndpoint: string) => {
  const client = new Storage({ apiEndpoint, projectId: GCS_PROJECT });
  const [bucket] = await client.createBucket(newBucket());

  return bucket;
};

const openGcs = async (apiEndpoint: string): Promise<Backend> => {
  const { name } = await createGcsBucket(apiEndpoint);

  const adapter = withEnv({ STORAGE_EMULATOR_HOST: apiEndpoint }, () =>
    gcs({ bucket: name, projectId: GCS_PROJECT })
  );

  // Under that variable Google's client leaves the API's path out of its URLs.
  adapter.raw.baseUrl = `${apiEndpoint}/storage/v1`;

  return { files: new Files({ adapter }) };
};

const openFirebase = async (apiEndpoint: string): Promise<Backend> => {
  const bucket = await createGcsBucket(apiEndpoint);

  return {
    files: new Files({
      adapter: firebaseStorage({
        app: bucket,
        bucket: bucket.name,
      }),
    }),
  };
};

const SERVER_REFUSES =
  "the server refuses the name, so the error is its own (Provider)";

/** What MinIO and RustFS both make of an odd name. */
const FETCH_NAMES = {
  'never confuses "/a.txt" with "a.txt"': "the server drops a leading slash",
  'never confuses "a//b.txt" with "a/b.txt"': SERVER_REFUSES,
};

/** The fetch client refuses dot segments before sending them. */
const AWS_NAMES = {
  ...FETCH_NAMES,
  'never confuses "../a.txt" with "a.txt"': SERVER_REFUSES,
  'never confuses "a/../b.txt" with "b.txt"': SERVER_REFUSES,
  'never confuses "a/./b.txt" with "a/b.txt"': SERVER_REFUSES,
  'never takes "." for the store itself': SERVER_REFUSES,
  'never takes ".." for the store itself': SERVER_REFUSES,
};

const SEAWEEDFS_NAMES = {
  'never confuses "folder/" with "folder"':
    "a file and a folder can't share a name, so the error is a Conflict",
};

const live = (
  name: string,
  variable: string,
  open: (url: string) => Promise<Backend>,
  target: Omit<ConformanceTarget, "open"> = {}
): void => {
  const url = process.env[variable];

  if (liveEnabled && url) {
    describeAdapter(name, { ...target, open: () => open(url) });

    return;
  }

  describe(name, () => {
    test.skip(`needs LIVE_TESTS=1 and ${variable}`, () => {
      // Nothing to run against.
    });
  });
};

const S3_SERVERS: (S3Server & {
  name: string;
  /** Names the server handles in its own way, whichever client sends them. */
  names?: Record<string, string>;
  /** The same, for names the fetch client refuses before sending them. */
  awsNames?: Record<string, string>;
})[] = [
  {
    adapter: minio,
    awsNames: AWS_NAMES,
    credentials: MINIO_ADMIN,
    name: "minio",
    names: FETCH_NAMES,
    region: "us-east-1",
  },
  {
    adapter: rustfs,
    awsNames: AWS_NAMES,
    credentials: MINIO_ADMIN,
    name: "rustfs",
    names: FETCH_NAMES,
    region: "us-east-1",
  },
  {
    adapter: garage,
    credentials: GARAGE_KEY,
    name: "garage",
    region: "garage",
  },
  {
    adapter: seaweedfs,
    awsNames: SEAWEEDFS_NAMES,
    credentials: MINIO_ADMIN,
    name: "seaweedfs",
    names: SEAWEEDFS_NAMES,
    region: "us-east-1",
  },
];

for (const { awsNames = {}, name, names = {}, ...server } of S3_SERVERS) {
  const variable = `${name.toUpperCase()}_EMULATOR_URL`;

  live(`${name} (live, aws-sdk)`, variable, openS3Server(server, "aws-sdk"), {
    knownGaps: awsNames,
  });

  live(`${name} (live, fetch)`, variable, openS3Server(server, "fetch"), {
    knownGaps: names,
  });
}

live("azure (live)", "AZURITE_EMULATOR_URL", openAzurite, {
  knownGaps: BACKSLASHES,
});

live("gcs (live)", "GCS_EMULATOR_URL", openGcs);

live("firebase-storage (live)", "GCS_EMULATOR_URL", openFirebase);
