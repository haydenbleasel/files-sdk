import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import {
  CLI_EXCLUDED_PROVIDERS,
  PROVIDER_NAMES as CLI_PROVIDER_NAMES,
} from "../src/cli/registry.js";
import {
  getProvider,
  getSecretEnvVars,
  listEnvVars,
  PROVIDER_NAMES,
  PROVIDERS,
} from "../src/providers/index.js";
import type { EnvVar } from "../src/providers/index.js";

const ROOT = path.join(import.meta.dirname, "..");

// Compare as plain strings: PROVIDER_NAMES is typed as the literal slug union,
// which doesn't line up with the `string[]` derived from package.json/Object.keys.
const CATALOG_SLUGS: string[] = [...PROVIDER_NAMES];

// Subpath exports that are not storage providers, so they have no catalog
// entry: the root barrel, the AI integrations, and the catalog module itself.
const NON_PROVIDER_EXPORTS = new Set([
  ".",
  "./ai-sdk",
  "./api",
  "./astro",
  "./audit",
  "./cache",
  "./claude",
  "./client",
  "./compression",
  "./content-type",
  "./dedup",
  "./effect",
  "./encryption",
  "./events",
  "./express",
  "./failover",
  "./fastify",
  "./hono",
  "./koa",
  "./loader",
  "./nestjs",
  "./next",
  "./nitro",
  "./openai",
  "./providers",
  "./react",
  "./signed-url-policy",
  "./soft-delete",
  "./svelte",
  "./sveltekit",
  "./tanstack-start",
  "./tiering",
  "./tracing",
  "./usage",
  "./validation",
  "./versioning",
  "./vue",
  "./zip",
]);

const packageJson = JSON.parse(
  readFileSync(path.join(ROOT, "package.json"), "utf-8")
) as { exports: Record<string, unknown> };

const allEnvNames = (vars: EnvVar[]): Set<string> => {
  const names = new Set<string>();

  for (const envVar of vars) {
    names.add(envVar.key);

    for (const alias of envVar.aliases ?? []) {
      names.add(alias);
    }
  }

  return names;
};

/** Every `.ts` file in an adapter's folder, concatenated. */
const adapterSource = (slug: string): string => {
  const dir = path.join(ROOT, "src", slug);

  return readdirSync(dir)
    .filter((name) => name.endsWith(".ts"))
    .map((name) => readFileSync(path.join(dir, name), "utf-8"))
    .join("\n");
};

/** Env vars read by a `readEnv("X")` call, or named in a `["KEY", "SECRET"]` pair. */
const readEnvKeys = (slug: string): Set<string> => {
  const source = adapterSource(slug);

  return new Set([
    ...[...source.matchAll(/readEnv\(\s*["'](?<env>[^"']+)["']\s*\)/gu)].map(
      (match) => match[1] as string
    ),
    ...[
      ...source.matchAll(
        /\[\s*"(?<key>[A-Z][\dA-Z_]+)",\s*"(?<secret>[A-Z][\dA-Z_]+)",?\s*\]/gu
      ),
    ].flatMap((match) => [match[1] as string, match[2] as string]),
  ]);
};

describe("providers catalog", () => {
  test("each entry's slug matches its key", () => {
    for (const [key, provider] of Object.entries(PROVIDERS)) {
      expect(provider.slug).toBe(key);
    }
  });

  test("PROVIDER_NAMES is the sorted, complete set of slugs", () => {
    expect(CATALOG_SLUGS).toEqual(Object.keys(PROVIDERS).toSorted());
  });

  test("catalog slugs match the storage subpath exports in package.json", () => {
    const exportSlugs = Object.keys(packageJson.exports)
      .filter((key) => !NON_PROVIDER_EXPORTS.has(key))
      .map((key) => key.replace(/^\.\//u, ""))
      .toSorted();

    expect(CATALOG_SLUGS).toEqual(exportSlugs);
  });

  test("CLI registry covers every provider except documented exclusions", () => {
    const expected = PROVIDER_NAMES.filter(
      (slug) => !CLI_EXCLUDED_PROVIDERS.has(slug)
    );

    expect([...CLI_PROVIDER_NAMES]).toEqual(expected);

    // Every exclusion must still be a real provider — no stale entries.
    for (const slug of CLI_EXCLUDED_PROVIDERS) {
      expect(getProvider(slug)).toBeDefined();
    }
  });

  // The catalog declares each provider's env vars by hand; this guard reads
  // every `.ts` file in the adapter's folder (so `s3/core.ts` counts for `s3`)
  // and checks both directions: every `readEnv("X")` literal is declared in
  // that provider's spec (as a key or alias), and every name the spec marks
  // `readBy: "files-sdk"` still appears as a string literal in that source
  // (a literal rather than a `readEnv` call, so reads routed through a local
  // helper still count). It catches an adapter gaining a new env var the
  // catalog forgets, and a catalog entry outliving the read. `sdk-chain` vars
  // (AWS/GCS credential chains, etc.) are listed for completeness but never
  // read by files-sdk, so the reverse check skips them.
  describe("each adapter's readEnv keys are declared in the catalog", () => {
    for (const slug of PROVIDER_NAMES) {
      test(slug, () => {
        const declared = allEnvNames(listEnvVars(slug));

        const undeclared = [...readEnvKeys(slug)].filter(
          (key) => !declared.has(key)
        );

        expect(undeclared).toEqual([]);
      });
    }
  });

  describe("each files-sdk-read catalog var is read by its adapter", () => {
    for (const slug of PROVIDER_NAMES) {
      test(slug, () => {
        const source = adapterSource(slug);

        const unread = [
          ...allEnvNames(
            listEnvVars(slug).filter((envVar) => envVar.readBy === "files-sdk")
          ),
        ].filter(
          (key) => !source.includes(`"${key}"`) && !source.includes(`'${key}'`)
        );

        expect(unread).toEqual([]);
      });
    }
  });
});

describe("getProvider", () => {
  test("returns the entry for a known slug", () => {
    const provider = getProvider("s3");
    expect(provider?.slug).toBe("s3");
    expect(provider?.name).toBe("S3");
  });

  test("returns undefined for an unknown slug", () => {
    expect(getProvider("not-a-real-provider")).toBeUndefined();
  });

  test("backblaze-b2 lists region as required config (no env fallback)", () => {
    expect(getProvider("backblaze-b2")?.env.config).toEqual([
      "bucket",
      "region",
    ]);
  });

  test("region-derived S3 wrappers list the config their adapter requires", () => {
    // akamai and ibm-cos derive the endpoint from `region`; oracle-cloud also
    // needs the tenancy namespace. `endpoint` is only an override for them.
    expect(getProvider("akamai")?.env.config).toEqual(["bucket", "region"]);
    expect(getProvider("ibm-cos")?.env.config).toEqual(["bucket", "region"]);
    expect(getProvider("oracle-cloud")?.env.config).toEqual([
      "bucket",
      "namespace",
      "region",
    ]);
  });

  test("pocketbase lists its required collection", () => {
    expect(getProvider("pocketbase")?.env.config).toEqual(["collection"]);
  });

  test("bunny-storage requires a region; firebase-storage's bucket is optional", () => {
    // bunnyStorage() throws without a region, and firebaseStorage() falls back
    // to `<projectId>.firebasestorage.app` when no bucket is set.
    const bunnyRequired = getProvider("bunny-storage")?.env.required?.map(
      (envVar) => envVar.key
    );

    expect(bunnyRequired).toContain("BUNNY_STORAGE_REGION");
    const firebase = getProvider("firebase-storage")?.env;
    expect(firebase?.required).toBeUndefined();
    expect(firebase?.optional?.map((envVar) => envVar.key)).toContain(
      "FIREBASE_STORAGE_BUCKET"
    );
  });
});

describe("listEnvVars", () => {
  test("returns an empty array for an unknown slug", () => {
    expect(listEnvVars("not-a-real-provider")).toEqual([]);
  });

  test("flattens required, credential-mode, and optional vars together", () => {
    // appwrite has one of each: a required project ID, a credential-mode API
    // key, and an optional endpoint.
    const keys = listEnvVars("appwrite").map((envVar) => envVar.key);
    expect(keys).toContain("APPWRITE_PROJECT_ID");
    expect(keys).toContain("APPWRITE_API_KEY");
    expect(keys).toContain("APPWRITE_ENDPOINT");
  });

  test("de-duplicates a var shared across credential modes", () => {
    // Azure repeats AZURE_STORAGE_ACCOUNT_NAME across three of its four modes;
    // it must come back exactly once.
    const occurrences = listEnvVars("azure").filter(
      (envVar) => envVar.key === "AZURE_STORAGE_ACCOUNT_NAME"
    );

    expect(occurrences).toHaveLength(1);
  });

  test("returns no vars for a credential-free provider", () => {
    expect(listEnvVars("fs")).toEqual([]);
  });
});

describe("getSecretEnvVars", () => {
  test("returns only the vars marked secret", () => {
    const secrets = getSecretEnvVars("azure");
    expect(secrets.length).toBeGreaterThan(0);
    expect(secrets.every((envVar) => envVar.secret)).toBe(true);
    // The account name is not a secret, so it must be filtered out.
    expect(secrets.map((envVar) => envVar.key)).not.toContain(
      "AZURE_STORAGE_ACCOUNT_NAME"
    );
  });

  test("returns an empty array for a credential-free provider", () => {
    expect(getSecretEnvVars("fs")).toEqual([]);
  });

  test("is always a secret-only subset of listEnvVars for every provider", () => {
    for (const slug of PROVIDER_NAMES) {
      const allKeys = new Set(listEnvVars(slug).map((envVar) => envVar.key));

      for (const secret of getSecretEnvVars(slug)) {
        expect(secret.secret).toBe(true);
        expect(allKeys.has(secret.key)).toBe(true);
      }
    }
  });
});
