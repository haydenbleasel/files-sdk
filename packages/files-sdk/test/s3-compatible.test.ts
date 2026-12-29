/**
 * Every adapter built with `s3Compatible()` is one row here: what it passes to
 * `s3()` when nothing is overridden, and what it refuses to start without. How
 * the adapters behave against a store is the conformance suite's job. A
 * provider with behaviour of its own (Backblaze B2) also has its own file.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";

import { akamai } from "../src/akamai/index.js";
import { alibaba } from "../src/alibaba/index.js";
import { backblazeB2 } from "../src/backblaze-b2/index.js";
import { coreweave } from "../src/coreweave/index.js";
import { digitaloceanSpaces } from "../src/digitalocean-spaces/index.js";
import { exoscale } from "../src/exoscale/index.js";
import { filebase } from "../src/filebase/index.js";
import { hetzner } from "../src/hetzner/index.js";
import { ibmCos } from "../src/ibm-cos/index.js";
import { idriveE2 } from "../src/idrive-e2/index.js";
import { Files } from "../src/index.js";
import type { Adapter } from "../src/index.js";
import type { S3CompatibleOptions } from "../src/internal/s3-compatible.js";
import { nebius } from "../src/nebius/index.js";
import { oracleCloud } from "../src/oracle-cloud/index.js";
import { ovhcloud } from "../src/ovhcloud/index.js";
import { scaleway } from "../src/scaleway/index.js";
import { storj } from "../src/storj/index.js";
import { tencent } from "../src/tencent/index.js";
import { tigris } from "../src/tigris/index.js";
import { vultr } from "../src/vultr/index.js";
import { wasabi } from "../src/wasabi/index.js";
import { yandex } from "../src/yandex/index.js";

interface Row {
  create: (opts: never) => Adapter<S3Client>;
  /** The key pair's env vars. */
  env: [accessKeyId: string, secretAccessKey: string];
  /** The endpoint's host, given the `region` the adapter is opened with. */
  host: (region: string) => string;
  /** The error label. */
  label: string;
  /** The region used by default. Without one, `region` is required. */
  region?: string;
  pathStyle?: boolean;
  /** Options the provider requires beyond `bucket` and `region`. */
  extra?: Record<string, string>;
}

const PROVIDERS: Record<string, Row> = {
  akamai: {
    create: akamai,
    env: ["AKAMAI_ACCESS_KEY_ID", "AKAMAI_SECRET_ACCESS_KEY"],
    host: (region) => `${region}.linodeobjects.com`,
    label: "Akamai",
  },
  alibaba: {
    create: alibaba,
    env: ["ALIBABA_ACCESS_KEY_ID", "ALIBABA_ACCESS_KEY_SECRET"],
    host: (region) => `oss-${region}.aliyuncs.com`,
    label: "Alibaba Cloud",
  },
  "backblaze-b2": {
    create: backblazeB2,
    env: ["B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY"],
    host: (region) => `s3.${region}.backblazeb2.com`,
    label: "Backblaze B2",
  },
  coreweave: {
    create: coreweave,
    env: ["COREWEAVE_ACCESS_KEY_ID", "COREWEAVE_SECRET_ACCESS_KEY"],
    host: () => "cwobject.com",
    label: "CoreWeave",
  },
  "digitalocean-spaces": {
    create: digitaloceanSpaces,
    env: ["DO_SPACES_KEY", "DO_SPACES_SECRET"],
    host: (region) => `${region}.digitaloceanspaces.com`,
    label: "Spaces",
  },
  exoscale: {
    create: exoscale,
    env: ["EXOSCALE_API_KEY", "EXOSCALE_API_SECRET"],
    host: (region) => `sos-${region}.exo.io`,
    label: "Exoscale",
  },
  filebase: {
    create: filebase,
    env: ["FILEBASE_ACCESS_KEY_ID", "FILEBASE_SECRET_ACCESS_KEY"],
    host: () => "s3.filebase.com",
    label: "Filebase",
    region: "us-east-1",
  },
  hetzner: {
    create: hetzner,
    env: ["HCLOUD_ACCESS_KEY_ID", "HCLOUD_SECRET_ACCESS_KEY"],
    host: (region) => `${region}.your-objectstorage.com`,
    label: "Hetzner",
  },
  "ibm-cos": {
    create: ibmCos,
    env: ["IBM_COS_ACCESS_KEY_ID", "IBM_COS_SECRET_ACCESS_KEY"],
    host: (region) => `s3.${region}.cloud-object-storage.appdomain.cloud`,
    label: "IBM Cloud Object Storage",
  },
  "idrive-e2": {
    create: idriveE2,
    env: ["IDRIVE_E2_ACCESS_KEY_ID", "IDRIVE_E2_SECRET_ACCESS_KEY"],
    extra: { endpoint: "https://l4g4.ch11.idrivee2-2.com" },
    host: () => "l4g4.ch11.idrivee2-2.com",
    label: "iDrive e2",
    region: "us-east-1",
  },
  nebius: {
    create: nebius,
    env: ["NEBIUS_ACCESS_KEY_ID", "NEBIUS_SECRET_ACCESS_KEY"],
    host: (region) => `storage.${region}.nebius.cloud`,
    label: "Nebius",
  },
  "oracle-cloud": {
    create: oracleCloud,
    env: ["OCI_ACCESS_KEY_ID", "OCI_SECRET_ACCESS_KEY"],
    extra: { namespace: "tenancy" },
    host: (region) => `tenancy.compat.objectstorage.${region}.oraclecloud.com`,
    label: "Oracle Cloud",
    pathStyle: true,
  },
  ovhcloud: {
    create: ovhcloud,
    env: ["OVH_ACCESS_KEY_ID", "OVH_SECRET_ACCESS_KEY"],
    host: (region) => `s3.${region}.io.cloud.ovh.net`,
    label: "OVHcloud",
  },
  scaleway: {
    create: scaleway,
    env: ["SCW_ACCESS_KEY", "SCW_SECRET_KEY"],
    host: (region) => `s3.${region}.scw.cloud`,
    label: "Scaleway",
  },
  storj: {
    create: storj,
    env: ["STORJ_ACCESS_KEY_ID", "STORJ_SECRET_ACCESS_KEY"],
    host: () => "gateway.storjshare.io",
    label: "Storj",
    pathStyle: true,
    region: "us-east-1",
  },
  tencent: {
    create: tencent,
    env: ["TENCENT_SECRET_ID", "TENCENT_SECRET_KEY"],
    host: (region) => `cos.${region}.myqcloud.com`,
    label: "Tencent Cloud",
  },
  tigris: {
    create: tigris,
    env: ["TIGRIS_ACCESS_KEY_ID", "TIGRIS_SECRET_ACCESS_KEY"],
    host: () => "fly.storage.tigris.dev",
    label: "Tigris",
    region: "auto",
  },
  vultr: {
    create: vultr,
    env: ["VULTR_ACCESS_KEY_ID", "VULTR_SECRET_ACCESS_KEY"],
    host: (region) => `${region}.vultrobjects.com`,
    label: "Vultr",
  },
  wasabi: {
    create: wasabi,
    env: ["WASABI_ACCESS_KEY_ID", "WASABI_SECRET_ACCESS_KEY"],
    host: (region) => `s3.${region}.wasabisys.com`,
    label: "Wasabi",
  },
  yandex: {
    create: yandex,
    env: ["YANDEX_ACCESS_KEY_ID", "YANDEX_SECRET_ACCESS_KEY"],
    host: () => "storage.yandexcloud.net",
    label: "Yandex Cloud",
    region: "ru-central1",
  },
};

const KEYS = { accessKeyId: "AKID", secretAccessKey: "SECRET" };
const REGION = "test-region-1";
const SRC = path.join(import.meta.dirname, "..", "src");

const hostOf = async (adapter: Adapter<S3Client>): Promise<string> => {
  const endpoint = await adapter.raw.config.endpoint?.();

  return `${endpoint?.protocol}//${endpoint?.hostname}`;
};

const restore = (name: string, value: string | undefined): void => {
  if (value === undefined) {
    Reflect.deleteProperty(process.env, name);
  } else {
    process.env[name] = value;
  }
};

test("every s3Compatible() adapter has a row", () => {
  const built = readdirSync(SRC, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() &&
    entry.name !== "internal" &&
    readdirSync(path.join(SRC, entry.name)).includes("index.ts") &&
    readFileSync(path.join(SRC, entry.name, "index.ts"), "utf-8").includes(
      "/s3-compatible.js"
    )
      ? [entry.name]
      : []
  );

  expect(Object.keys(PROVIDERS).toSorted()).toEqual(built.toSorted());
});

for (const [slug, row] of Object.entries(PROVIDERS)) {
  describe(`${slug} adapter`, () => {
    const defaults = {
      bucket: "uploads",
      ...(row.region === undefined && { region: REGION }),
      ...row.extra,
    };

    const open = (opts: Partial<S3CompatibleOptions> = {}): Adapter<S3Client> =>
      row.create({ ...defaults, ...KEYS, ...opts } as never);

    const saved = row.env.map((name) => process.env[name]);
    let s3Mock: ReturnType<typeof mockClient> | undefined;

    beforeEach(() => {
      for (const name of row.env) {
        restore(name, undefined);
      }
    });

    afterEach(() => {
      s3Mock?.restore();

      for (const [index, name] of row.env.entries()) {
        restore(name, saved[index]);
      }
    });

    test("points at the provider, with its region and URL style", async () => {
      const adapter = open();
      const region = row.region ?? REGION;
      expect(adapter.name).toBe(slug);
      expect(await adapter.raw.config.region()).toBe(region);
      expect(await hostOf(adapter)).toBe(`https://${row.host(region)}`);
      expect(await adapter.raw.config.forcePathStyle).toBe(
        row.pathStyle ?? false
      );
    });

    test("takes another region, endpoint and URL style", async () => {
      const elsewhere = open({ region: "other-region-2" });
      expect(await elsewhere.raw.config.region()).toBe("other-region-2");
      expect(await hostOf(elsewhere)).toBe(
        `https://${row.host("other-region-2")}`
      );

      const custom = open({
        endpoint: "https://custom.example.com:8443",
        forcePathStyle: !row.pathStyle,
      });

      const endpoint = await custom.raw.config.endpoint?.();
      expect(endpoint?.hostname).toBe("custom.example.com");
      expect(endpoint?.port).toBe(8443);
      expect(await custom.raw.config.forcePathStyle).toBe(!row.pathStyle);
    });

    test("names each option it can't start without", () => {
      const required = [
        ...(row.region === undefined ? ["region"] : []),
        ...Object.keys(row.extra ?? {}),
      ];

      for (const option of required) {
        expect(() => open({ [option]: "" })).toThrow(
          `${slug} adapter: missing ${option}. Pass \`${option}\` (`
        );
      }
    });

    test("reads its key pair from the environment", async () => {
      expect(() => row.create(defaults as never)).toThrow(
        `${slug} adapter: missing credentials. Pass \`accessKeyId\` + \`secretAccessKey\` or set ${row.env.join(" + ")}.`
      );
      process.env[row.env[0]] = "ENV_KEY";
      process.env[row.env[1]] = "ENV_SECRET";
      const adapter = row.create(defaults as never);
      expect(await adapter.raw.config.credentials()).toMatchObject({
        accessKeyId: "ENV_KEY",
        secretAccessKey: "ENV_SECRET",
      });
      expect(await open().raw.config.credentials()).toMatchObject(KEYS);
    });

    test("signs URLs for the provider, or joins publicBaseUrl", async () => {
      const url = await open().url("a.txt");
      expect(new URL(url).hostname).toEndWith(row.host(row.region ?? REGION));
      expect(new URL(url).pathname).toEndWith("/a.txt");
      expect(url).toContain("X-Amz-Signature=");
      expect(url).toContain("X-Amz-Expires=3600");
      expect(await open({ defaultUrlExpiresIn: 600 }).url("a.txt")).toContain(
        "X-Amz-Expires=600"
      );
      const cdn = open({ publicBaseUrl: "https://cdn.example.com" });
      expect(await cdn.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    });

    test("goes through the S3 client and labels its errors", async () => {
      const files = new Files({ adapter: open(), retries: 0 });
      s3Mock = mockClient(S3Client);
      s3Mock.on(PutObjectCommand).resolves({ ETag: '"ok"' });
      const uploaded = await files.upload("a.txt", "hi");
      expect(uploaded.etag).toBe("ok");

      // No message of its own, so the label is what the caller sees.
      const failure = new Error("unused");
      failure.message = "";
      s3Mock
        .on(HeadObjectCommand)
        .rejects(
          Object.assign(failure, { $metadata: { httpStatusCode: 500 } })
        );
      await expect(files.head("a.txt")).rejects.toMatchObject({
        code: "Provider",
        message: `${row.label} error`,
      });
    });
  });
}

test("oracle-cloud refuses a namespace that would change the host", () => {
  expect(() =>
    oracleCloud({
      ...KEYS,
      bucket: "uploads",
      namespace: "evil.example/",
      region: "us-ashburn-1",
    })
  ).toThrow(/`namespace` is part of the request's host name/u);
});
