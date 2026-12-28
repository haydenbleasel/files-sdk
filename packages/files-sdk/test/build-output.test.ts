import { expect, test } from "bun:test";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { build } from "esbuild";

import pkg from "../package.json" with { type: "json" };
import type * as ApiModule from "../src/api/index.js";
import type * as FsModule from "../src/fs/index.js";
import type * as RootModule from "../src/index.js";
import type * as MemoryModule from "../src/memory/index.js";

// Regression guard for #67: the published CLI bundle must never statically
// import an optional peer dependency. The registry lazy-loads providers via
// `await import(...)`, but a bundler config change (e.g. `splitting: false`)
// can inline those modules and hoist their external imports to the top level,
// making `files --help` crash unless every optional peer is installed. This
// walks the transitive *static* import graph of dist/cli/index.js — dynamic
// imports are exactly the lazy boundary, so they're not followed.

// The cold-start build (tsc included) can take a while on CI runners.
const COLD_BUILD_TIMEOUT_MS = 120_000;

const pkgRoot = path.resolve(import.meta.dirname, "..");
const distDir = path.resolve(pkgRoot, "dist");
const srcDir = path.resolve(pkgRoot, "src");
const cliBundle = path.resolve(distDir, "cli/index.js");
const loaderBundle = path.resolve(distDir, "loader/index.js");

const optionalPeers = Object.entries(pkg.peerDependenciesMeta ?? {})
  .filter(([, meta]) => (meta as { optional?: boolean }).optional)
  .map(([name]) => name);

// Hard runtime dependencies ship with every install of the package, so a
// static import of one is always resolvable — unlike the optional peers and
// stray externals these assertions exist to catch.
const runtimeDeps = new Set(Object.keys(pkg.dependencies ?? {}));

/**
 * Collect every external specifier that appears in a *static* import
 * reachable from `entry`. By default the walk stops at dynamic imports —
 * they are the lazy boundary for the Node CLI. `followDynamic` also walks
 * through relative dynamic imports (still only recording static externals):
 * that is the consumer-bundler view, where dynamically-reached chunks are
 * resolved at build time too (#105).
 */
const staticExternals = (
  entry: string,
  { followDynamic = false } = {}
): Set<string> => {
  const transpiler = new Bun.Transpiler({ loader: "js" });
  const visited = new Set<string>();
  const externals = new Set<string>();
  const queue = [entry];

  while (queue.length > 0) {
    const file = queue.pop();

    if (!file || visited.has(file)) {
      continue;
    }

    visited.add(file);
    // The CLI entry starts with a shebang, which the transpiler rejects.
    const source = readFileSync(file, "utf-8").replace(/^#![^\n]*\n/u, "");

    for (const imp of transpiler.scanImports(source)) {
      const isStatic = imp.kind === "import-statement";

      if (!(isStatic || (followDynamic && imp.kind === "dynamic-import"))) {
        continue;
      }

      if (imp.path.startsWith(".")) {
        queue.push(path.resolve(path.dirname(file), imp.path));
      } else if (isStatic) {
        externals.add(imp.path);
      }
    }
  }

  return externals;
};

/** Optional peers reachable from `bundle` via static imports — must be []. */
const offendingOptionalPeers = (
  bundle: string,
  opts?: { followDynamic?: boolean }
): string[] => {
  const externals = staticExternals(bundle, opts);

  return optionalPeers.filter((peer) =>
    [...externals].some(
      (specifier) => specifier === peer || specifier.startsWith(`${peer}/`)
    )
  );
};

const newestSourceMtime = () =>
  Math.max(
    statSync(path.resolve(pkgRoot, "scripts/build.ts")).mtimeMs,
    ...readdirSync(srcDir, { encoding: "utf-8", recursive: true }).map(
      (entry) => statSync(path.resolve(srcDir, entry)).mtimeMs
    )
  );

// CI's test job runs `bun test` on a fresh checkout without building, so
// produce dist/ with the real build script when it is absent — the guards must
// scan output of the actual build config, not a replica. Rebuild a dist/ older
// than the sources too: the behavioural guards (#164) would otherwise test
// whatever was last built rather than the code being committed.
const ensureBuilt = () => {
  const isFresh =
    existsSync(cliBundle) &&
    existsSync(loaderBundle) &&
    statSync(cliBundle).mtimeMs >= newestSourceMtime();

  if (!isFresh) {
    const proc = Bun.spawnSync(["bun", "scripts/build.ts"], {
      cwd: pkgRoot,
      stderr: "pipe",
      stdout: "pipe",
    });

    if (!proc.success) {
      throw new Error(`build failed:\n${proc.stderr.toString()}`);
    }
  }
};

test(
  "the packed SDK includes the MIT notice and no declaration maps",
  async () => {
    ensureBuilt();
    const dir = mkdtempSync(path.join(tmpdir(), "files-sdk-pack-"));

    try {
      const filename = path.join(dir, "files-sdk.tgz");

      const result = Bun.spawnSync(
        ["bun", "pm", "pack", "--ignore-scripts", "--filename", filename],
        { cwd: pkgRoot, stderr: "pipe", stdout: "pipe" }
      );

      expect(result.success, result.stderr.toString()).toBe(true);
      const archive = new Bun.Archive(readFileSync(filename));
      const files = await archive.files("package/LICENSE");

      const license = readFileSync(
        path.resolve(pkgRoot, "../../LICENSE"),
        "utf-8"
      );

      expect(license).toContain("Permission is hereby granted");
      expect(await files.get("package/LICENSE")?.text()).toBe(license);

      // They would point at `src/`, which the package doesn't include.
      const maps = await archive.files("package/dist/**/*.d.ts.map");

      expect([...maps.keys()]).toEqual([]);
    } finally {
      rmSync(dir, { force: true, recursive: true });
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

test(
  "CLI bundle never statically imports an optional peer dependency (#67)",
  () => {
    ensureBuilt();

    // Sanity: an empty list would make the assertion below pass vacuously.
    expect(optionalPeers.length).toBeGreaterThan(0);

    expect(offendingOptionalPeers(cliBundle)).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// The `mcp` subcommand lazy-loads a module the build splits into a
// `dist/chunk-*.js`, one directory shallower than `dist/cli/index.js`. It once
// read its version from a fixed `../../package.json`, which resolved from
// `src/cli/` but not from the chunk, so the published server failed at startup
// with a misleading "install @modelcontextprotocol/sdk" error.
test(
  "built CLI starts the MCP server and reports the package version",
  () => {
    ensureBuilt();
    const root = mkdtempSync(path.join(tmpdir(), "files-sdk-mcp-"));

    try {
      const initialize = JSON.stringify({
        id: 1,
        jsonrpc: "2.0",
        method: "initialize",
        params: {
          capabilities: {},
          clientInfo: { name: "build-output-test", version: "0" },
          protocolVersion: "2025-06-18",
        },
      });

      const proc = Bun.spawnSync(
        [
          process.execPath,
          cliBundle,
          "--provider",
          "fs",
          "--root",
          root,
          "mcp",
        ],
        {
          stderr: "pipe",
          stdin: Buffer.from(`${initialize}\n`),
          stdout: "pipe",
          timeout: 30_000,
        }
      );

      const [firstLine = ""] = proc.stdout.toString().split("\n");

      const reply = JSON.parse(firstLine) as {
        result?: { serverInfo?: unknown };
      };

      expect(reply.result?.serverInfo).toEqual({
        name: "files-sdk",
        version: pkg.version,
      });
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

test(
  "public loader exports loadFiles without eager optional peer imports",
  async () => {
    ensureBuilt();
    const mod = (await import(loaderBundle)) as Record<string, unknown>;
    expect(typeof mod.loadFiles).toBe("function");

    expect(offendingOptionalPeers(loaderBundle)).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// Regression guard for #164: `files-sdk` and `files-sdk/api` are built in
// separate passes, so each bundles its own copy of `FilesError`. A
// `FilesError` from the package root thrown in `authorize` must still map to
// its status, not fall through to a generic 500.
test(
  "api router maps a FilesError from the root entry to its status (#164)",
  async () => {
    ensureBuilt();

    const { createFiles, FilesError } = (await import(
      path.resolve(distDir, "index.js")
    )) as typeof RootModule;

    const { createFilesRouter } = (await import(
      path.resolve(distDir, "api/index.js")
    )) as typeof ApiModule;

    const { memory } = (await import(
      path.resolve(distDir, "memory/index.js")
    )) as typeof MemoryModule;

    const router = createFilesRouter({
      authorize: () => {
        throw new FilesError("Unauthorized", "Sign in first.");
      },
      files: createFiles({ adapter: memory() }),
      secret: "x".repeat(40),
    });

    const res = await router.handle(
      new Request("http://localhost/api/files", {
        body: JSON.stringify({ op: "list" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    );

    expect(res.status).toBe(401);
  },
  COLD_BUILD_TIMEOUT_MS
);

// The gateway recognizes an adapter's `responseContentDisposition` refusal by
// a registry-symbol brand, because `files-sdk/api` (edge pass) and the Node
// adapters each bundle their own copy of `internal/errors.ts`. Drive the built
// router over the built `fs` adapter: the `url` op must answer with the
// gateway's own guidance (refusal recognized), and an inline `authorize`
// policy must mint the URL without the disposition.
test(
  "api router recognizes a disposition refusal from a separately bundled adapter",
  async () => {
    ensureBuilt();

    const { createFiles } = (await import(
      path.resolve(distDir, "index.js")
    )) as typeof RootModule;

    const { createFilesRouter } = (await import(
      path.resolve(distDir, "api/index.js")
    )) as typeof ApiModule;

    const { fs: fsAdapter } = (await import(
      path.resolve(distDir, "fs/index.js")
    )) as typeof FsModule;

    const root = mkdtempSync(path.join(tmpdir(), "files-sdk-build-output-"));

    try {
      const files = createFiles({
        adapter: fsAdapter({ root, urlBaseUrl: "https://static.test/files/" }),
      });

      await files.upload("a.txt", "hello");

      const urlOp = (disposition?: string) =>
        createFilesRouter({
          authorize: () => (disposition ? { disposition } : undefined),
          files,
          secret: "x".repeat(40),
        }).handle(
          new Request("http://localhost/api/files", {
            body: JSON.stringify({ key: "a.txt", op: "url" }),
            headers: { "content-type": "application/json" },
            method: "POST",
          })
        );

      const refused = await urlOp();
      // An `Unsupported` refusal: the client can act on it, so it's a 422.
      expect(refused.status).toBe(422);

      const { error } = (await refused.json()) as {
        error: { message: string };
      };

      expect(error.message).toContain(
        'Return { disposition: "inline" } from authorize'
      );

      const inline = await urlOp("inline");
      expect(inline.status).toBe(200);
      expect(((await inline.json()) as { url: string }).url).toBe(
        "https://static.test/files/a.txt"
      );
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

// Regression guard for #105: consumer bundlers (rolldown-vite + the
// Cloudflare Vite plugin, …) resolve the whole module graph at build time,
// including chunks reached only through dynamic imports — so a *static*
// `@aws-sdk/*` import anywhere behind the r2 entry's lazy `import()` boundary
// hard-errors (MISSING_EXPORT) against the bundler's optional-peer
// placeholder, even though that code never runs on the binding/fetch paths.
// Walk the r2 graph the way a bundler does — through dynamic imports — and
// require that optional peers only ever appear as dynamic specifiers.
test(
  "r2 bundle never statically imports an optional peer, even across dynamic chunks (#105)",
  () => {
    ensureBuilt();
    const r2Bundle = path.resolve(distDir, "r2/index.js");
    expect(offendingOptionalPeers(r2Bundle, { followDynamic: true })).toEqual(
      []
    );
  },
  COLD_BUILD_TIMEOUT_MS
);

// The s3-fetch entry is the public home of the aws4fetch engine and must stay
// installable without any `@aws-sdk/*` peer — that is its whole reason to
// exist. Guard the graph the same way as r2.
test(
  "s3-fetch bundle never imports an optional peer, even across dynamic chunks",
  () => {
    ensureBuilt();
    const s3FetchBundle = path.resolve(distDir, "s3-fetch/index.js");
    expect(
      offendingOptionalPeers(s3FetchBundle, { followDynamic: true })
    ).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// minio() offers the same two engines as r2(); on the fetch engine a Worker
// bundle must stay `@aws-sdk/*`-free, so the aws-sdk path is lazy (#155).
test(
  "minio bundle never statically imports an optional peer, even across dynamic chunks",
  () => {
    ensureBuilt();
    const minioBundle = path.resolve(distDir, "minio/index.js");
    expect(
      offendingOptionalPeers(minioBundle, { followDynamic: true })
    ).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// The other self-hosted servers share minio()'s two-engine model
// (`internal/s3-server.ts`), so the same guard applies.
test.each(["garage", "rustfs", "seaweedfs"])(
  "%s bundle never statically imports an optional peer, even across dynamic chunks",
  (slug) => {
    ensureBuilt();
    const bundle = path.resolve(distDir, slug, "index.js");
    expect(offendingOptionalPeers(bundle, { followDynamic: true })).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// Wrangler bundles a Worker with esbuild, resolving with these conditions
// (Wrangler 4's `getBuildConditions()` default) on esbuild's default browser
// platform.
const WRANGLER_CONDITIONS = ["workerd", "worker", "browser"];

// The subpaths a Worker reaches for without any `@aws-sdk/*` package: the
// root, r2 (binding, hybrid, and fetch engines), the fetch engines of the
// self-hosted servers, and s3-fetch.
const WORKER_SUBPATHS = [
  "files-sdk",
  "r2",
  "minio",
  "rustfs",
  "garage",
  "seaweedfs",
  "s3-fetch",
].map((sub) => (sub === "files-sdk" ? sub : `files-sdk/${sub}`));

// The four `@aws-sdk/*` specifiers the lazy "aws-sdk" engine loads.
const AWS_SDK_ENGINE_PEERS = [
  "@aws-sdk/client-s3",
  "@aws-sdk/lib-storage",
  "@aws-sdk/s3-presigned-post",
  "@aws-sdk/s3-request-presigner",
];

// Regression guard: r2 and the self-hosted servers load the "aws-sdk" engine through
// literal `import("@aws-sdk/…")` calls, and esbuild resolves those at build
// time. Unhandled, they failed `wrangler deploy` / `wrangler dev` with `Could
// not resolve "@aws-sdk/client-s3"` for a Worker that only uses the binding or
// the fetch engine and never installed the optional peers. Install the built
// package into a scratch `node_modules` outside the repo — so nothing
// resolves `@aws-sdk/*` — and bundle each subpath the way Wrangler does.
test(
  "Worker bundles build with no @aws-sdk/* installed, bundling none of it",
  async () => {
    ensureBuilt();
    const sandbox = mkdtempSync(path.join(tmpdir(), "files-sdk-workerd-"));

    try {
      const installed = path.join(sandbox, "node_modules", "files-sdk");
      cpSync(distDir, path.join(installed, "dist"), {
        filter: (src) => !(src.endsWith(".map") || src.endsWith(".d.ts")),
        recursive: true,
      });
      writeFileSync(path.join(installed, "package.json"), JSON.stringify(pkg));

      for (const specifier of WORKER_SUBPATHS) {
        // A build error rejects here, failing the test with esbuild's message.
        // eslint-disable-next-line no-await-in-loop -- one Worker bundle per subpath, reported in turn
        const result = await build({
          absWorkingDir: sandbox,
          bundle: true,
          conditions: WRANGLER_CONDITIONS,
          // Runtime dependencies install with the package; only the
          // optional peers are absent.
          external: [...runtimeDeps],
          format: "esm",
          logLevel: "silent",
          metafile: true,
          stdin: {
            contents: `export * from ${JSON.stringify(specifier)};`,
            resolveDir: sandbox,
          },
          write: false,
        });

        const bundled = Object.keys(result.metafile.inputs).filter((input) =>
          input.includes("@aws-sdk")
        );

        expect({ bundled, specifier }).toEqual({ bundled: [], specifier });
        // What remains are the engine's run-time imports, which reject (and
        // map to a FilesError) only if the "aws-sdk" engine actually runs.
        const [output] = result.outputFiles;

        const leftovers = new Set(
          [
            ...(output?.text ?? "").matchAll(
              /["'](?<name>@aws-sdk\/[^"']+)["']/gu
            ),
          ]
            // `?? []` drops a match with no capture: flatMap flattens it away.
            .flatMap((match) => match.groups?.name ?? [])
        );

        expect(
          [...leftovers].every((name) => AWS_SDK_ENGINE_PEERS.includes(name))
        ).toBe(true);
      }
    } finally {
      rmSync(sandbox, { force: true, recursive: true });
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

// The other half of the trade: when the peers *are* installed, a bundler must
// still resolve and bundle the "aws-sdk" engine — a non-literal import() would
// dodge the build error above but leave Next.js/Vite/Wrangler users of
// `client: "aws-sdk"` with a module that can't load at run time.
test(
  "a bundler still resolves the aws-sdk engine's peers when they are installed",
  async () => {
    ensureBuilt();

    const result = await build({
      bundle: true,
      entryPoints: [path.resolve(distDir, "r2/index.js")],
      format: "esm",
      logLevel: "silent",
      metafile: true,
      platform: "node",
      write: false,
    });

    const inputs = Object.keys(result.metafile.inputs);

    for (const peer of AWS_SDK_ENGINE_PEERS) {
      expect({
        peer,
        resolved: inputs.some((input) =>
          input.includes(`node_modules/${peer}/`)
        ),
      }).toEqual({ peer, resolved: true });
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

// The firebase-storage entry reaches `firebase-admin` only through the
// `createRequire` loader — invisible to bundlers — so an injected `Bucket`
// works without the peer being resolvable. Guard against a top-level
// `firebase-admin` import creeping back into the graph.
test(
  "firebase-storage bundle never statically imports an optional peer, even across dynamic chunks",
  () => {
    ensureBuilt();
    const firebaseBundle = path.resolve(distDir, "firebase-storage/index.js");
    expect(
      offendingOptionalPeers(firebaseBundle, { followDynamic: true })
    ).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

test(
  "react bundle is a `use client` module importing only react",
  () => {
    ensureBuilt();
    const reactBundle = path.resolve(distDir, "react/index.js");
    expect(readFileSync(reactBundle, "utf-8").startsWith('"use client";')).toBe(
      true
    );
    const externals = [...staticExternals(reactBundle)];
    expect(
      externals.filter((e) => e !== "react" && !runtimeDeps.has(e))
    ).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

test(
  "gateway, client and next bundles have no node: static imports",
  () => {
    ensureBuilt();

    for (const sub of [
      "api/index.js",
      "client/index.js",
      "hono/index.js",
      "next/index.js",
    ]) {
      const externals = [...staticExternals(path.resolve(distDir, sub))];
      expect(externals.filter((e) => e.startsWith("node:"))).toEqual([]);
    }
  },
  COLD_BUILD_TIMEOUT_MS
);

test(
  "framework bundles import only their framework",
  () => {
    ensureBuilt();
    // vue imports only `vue`; svelte uses an inline store + a type-only
    // `Readable`, so it imports nothing external beyond runtime deps at all.
    const vue = [...staticExternals(path.resolve(distDir, "vue/index.js"))];
    expect(vue.filter((e) => e !== "vue" && !runtimeDeps.has(e))).toEqual([]);

    const svelte = [
      ...staticExternals(path.resolve(distDir, "svelte/index.js")),
    ];

    expect(svelte.filter((e) => !runtimeDeps.has(e))).toEqual([]);
  },
  COLD_BUILD_TIMEOUT_MS
);

// A pure named re-export entry (`export { x } from "./y"`) is stripped by Bun to
// an unbound stub — the runtime export is missing even though the .d.ts is fine,
// and `src`-importing tests never catch it. This imports each shipped bundle and
// asserts the public factory/hook actually resolves to a function.
test(
  "public app-layer bundles export bound runtime values",
  async () => {
    ensureBuilt();

    const cases: [string, string[]][] = [
      ["client", ["createFilesClient", "aggregate"]],
      ["api", ["createFilesRouter"]],
      ["next", ["createRouteHandler"]],
      ["hono", ["createRouteHandler"]],
      ["express", ["createRouteHandler"]],
      ["react", ["useFiles", "useList", "useFile", "useSearch"]],
      ["vue", ["useFiles", "useList", "useFile", "useSearch"]],
      ["svelte", ["useFiles", "useList", "useFile", "useSearch"]],
    ];

    for (const [sub, names] of cases) {
      // eslint-disable-next-line no-await-in-loop -- imports each built subpath and asserts its exports in turn
      const mod = (await import(
        path.resolve(distDir, sub, "index.js")
      )) as Record<string, unknown>;

      for (const name of names) {
        expect(typeof mod[name]).toBe("function");
      }
    }
  },
  COLD_BUILD_TIMEOUT_MS
);
