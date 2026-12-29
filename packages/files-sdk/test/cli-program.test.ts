import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";

import { PROVIDER_OPTION_KEYS } from "../src/cli/loader.js";
import * as realMcp from "../src/cli/mcp.js";
import { buildProgram } from "../src/cli/program.js";
import { PROVIDER_NAMES } from "../src/cli/registry.js";

// The mcp subcommand pulls its module in via a dynamic import inside its action
// handler — that's load-bearing because @modelcontextprotocol/sdk is optional
// and the real server attaches to stdin. Rather than `mock.module` the whole
// module (a process-wide override that leaks into other test files and can't be
// reliably reverted — it previously broke cli-mcp's startMcpServer test), we
// inject a stub loader into buildProgram. The stub spreads the real module so
// only `startMcpServer` is replaced, keeping the loader's type honest.
let mcpStartCalls = 0;
const mcpStartArgs: unknown[] = [];

const loadStubMcp = (): Promise<typeof realMcp> =>
  Promise.resolve({
    ...realMcp,
    startMcpServer: (opts: unknown) => {
      mcpStartCalls += 1;
      mcpStartArgs.push(opts);

      return Promise.resolve();
    },
  });

// Integration tests for program.ts — they drive `parseAsync` end-to-end against
// the fs adapter so the wrap()/resolveOpts/action-builder paths get exercised.
// commands.ts logic itself is unit-tested elsewhere; here we only care that the
// CLI plumbing (argv → opts → action) is wired correctly.

type WriteFn = typeof process.stdout.write;

type ExitFn = typeof process.exit;

interface Capture {
  stdout: string[];
  stderr: string[];
  exits: number[];
  restore: () => void;
}

const toStr = (chunk: unknown): string =>
  typeof chunk === "string"
    ? chunk
    : Buffer.from(chunk as Uint8Array).toString("utf-8");

const capture = (): Capture => {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const exits: number[] = [];
  const origOut = process.stdout.write.bind(process.stdout) as WriteFn;
  const origErr = process.stderr.write.bind(process.stderr) as WriteFn;
  const origExit = process.exit.bind(process) as ExitFn;
  const origExitCode = process.exitCode;
  (process.stdout as { write: WriteFn }).write = ((chunk: unknown) => {
    stdout.push(toStr(chunk));

    return true;
  }) as WriteFn;
  (process.stderr as { write: WriteFn }).write = ((chunk: unknown) => {
    stderr.push(toStr(chunk));

    return true;
  }) as WriteFn;
  (process as { exit: ExitFn }).exit = ((code?: number): never => {
    exits.push(code ?? 0);
    throw new Error(`__exit:${code ?? 0}`);
  }) as ExitFn;

  return {
    exits,
    restore() {
      (process.stdout as { write: WriteFn }).write = origOut;
      (process.stderr as { write: WriteFn }).write = origErr;
      (process as { exit: ExitFn }).exit = origExit;
      // Commands may signal failure via process.exitCode; reset it or a
      // test's failure code would leak into the runner's own exit status.
      // Bun ignores assigning `undefined` here, so reset to 0 explicitly.
      process.exitCode = origExitCode ?? 0;
    },
    stderr,
    stdout,
  };
};

const lastJson = (chunks: string[]): Record<string, unknown> => {
  const lines = chunks.join("").trim().split("\n");

  return JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;
};

const tmpDirs: string[] = [];
let root: string;
let cap: Capture;

const run = (...argv: string[]): Promise<unknown> =>
  buildProgram(loadStubMcp).parseAsync(["bun", "files", ...argv]);

beforeEach(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-prog-"));
  tmpDirs.push(root);
  cap = capture();
});

afterEach(async () => {
  cap.restore();
  await Promise.all(
    tmpDirs.splice(0).map((d) => fsp.rm(d, { force: true, recursive: true }))
  );
});

describe("cli/program help text", () => {
  test("the description counts the registered providers", () => {
    expect(buildProgram(loadStubMcp).description()).toContain(
      `uniform interface over ${PROVIDER_NAMES.length} object storage providers`
    );
  });
});

describe("cli/program global flags", () => {
  test("every provider flag is a key `--to` accepts, and vice versa", () => {
    // Not provider config: how the CLI prints, and commander's own --version.
    const cliOnly = new Set(["dryRun", "json", "pretty", "verbose", "version"]);

    const flags = buildProgram(loadStubMcp)
      .options.map((option) => option.attributeName())
      .filter((name) => !cliOnly.has(name));

    expect(
      flags.map((name) => (name === "keyPrefix" ? "prefix" : name)).toSorted()
    ).toEqual(Object.keys(PROVIDER_OPTION_KEYS).toSorted());
  });
});

describe("cli/program parseAsync (fs end-to-end)", () => {
  test("upload <key> --file ... --provider fs --root ...", async () => {
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "payload");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "upload",
      "remote/key.txt",
      "--file",
      local,
      "--content-type",
      "text/plain",
      "--cache-control",
      "no-cache",
      "--metadata",
      "x=1",
      "--metadata",
      "y=two"
    );
    expect(await fsp.readFile(path.join(root, "remote/key.txt"), "utf-8")).toBe(
      "payload"
    );
    const result = lastJson(cap.stdout);
    expect(result.key).toBe("remote/key.txt");
  });

  test("download <key> --out <path>", async () => {
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "downloaded body");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "upload",
      "src.txt",
      "--file",
      local
    );
    cap.stdout.length = 0;

    const dest = path.join(root, "got.bin");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "download",
      "src.txt",
      "--out",
      dest
    );
    expect(await fsp.readFile(dest, "utf-8")).toBe("downloaded body");
  });

  test("list --prefix --limit (intArg coerces, dry-run echoes)", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "list",
      "--prefix",
      "p/",
      "--limit",
      "5",
      "--cursor",
      "abc",
      "--delimiter",
      "/"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "list",
      cursor: "abc",
      delimiter: "/",
      dryRun: true,
      limit: 5,
      prefix: "p/",
      provider: "fs",
    });
  });

  test("search <pattern> wires --prefix/--limit/--max-results/--case-insensitive", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "search",
      "docs/*.pdf",
      "--prefix",
      "docs/",
      "--limit",
      "3",
      "--max-results",
      "7",
      "--case-insensitive"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "search",
      caseInsensitive: true,
      dryRun: true,
      limit: 3,
      match: "glob",
      maxResults: 7,
      pattern: "docs/*.pdf",
      prefix: "docs/",
      provider: "fs",
    });
  });

  test("search --regex and --match resolve the match mode", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "search",
      "\\.pdf$",
      "--regex"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "search",
      match: "regex",
      pattern: "\\.pdf$",
    });

    cap.stdout.length = 0;
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "search",
      "report",
      "--match",
      "substring"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "search",
      match: "substring",
      pattern: "report",
    });
  });

  test("search --match rejects modes outside glob/regex/substring/exact", async () => {
    // Previously an unknown mode fell through to the regex branch, so a typo
    // like `--match global` surfaced as a confusing regex error.
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--dry-run",
        "search",
        "report",
        "--match",
        "global"
      )
    ).rejects.toThrow("__exit:2");
    expect(cap.stderr.join("")).toContain(
      "Allowed choices are glob, regex, substring, exact"
    );
  });

  test("head/exists/delete/copy/url dry-run go through their action builders", async () => {
    for (const argv of [
      ["head", "k"],
      ["exists", "k"],
      ["delete", "k"],
      ["copy", "a", "b"],
      ["url", "k", "--expires-in", "60"],
    ]) {
      cap.stdout.length = 0;
      // eslint-disable-next-line no-await-in-loop -- each run asserts against the shared stdout capture it just reset
      await run("--provider", "fs", "--root", root, "--dry-run", ...argv);
      expect(lastJson(cap.stdout).dryRun).toBe(true);
    }
  });

  test("capabilities goes through its action builder and prints the snapshot", async () => {
    // No dry-run path — it's pure introspection, so it runs against the fs
    // adapter and emits its capability snapshot.
    await run("--provider", "fs", "--root", root, "capabilities");
    expect(lastJson(cap.stdout)).toMatchObject({
      rangeRead: true,
      serverSideCopy: true,
      signedUrl: { supported: false },
    });
  });

  test("move <from> <to> renames the key through its action builder", async () => {
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "moved body");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "upload",
      "src/from.txt",
      "--file",
      local
    );
    cap.stdout.length = 0;

    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "move",
      "src/from.txt",
      "dst/to.txt"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      from: "src/from.txt",
      moved: true,
      to: "dst/to.txt",
    });
    expect(await fsp.readFile(path.join(root, "dst/to.txt"), "utf-8")).toBe(
      "moved body"
    );
    await expect(fsp.access(path.join(root, "src/from.txt"))).rejects.toThrow();
  });

  test("sign-upload --expires-in (intArg) + --max-size + --min-size", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "sign-upload",
      "key.bin",
      "--expires-in",
      "120",
      "--max-size",
      "1024",
      "--min-size",
      "1"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "sign-upload",
      expiresIn: 120,
      key: "key.bin",
      maxSize: 1024,
      minSize: 1,
    });
  });

  test("--config-json is parsed and merged with typed flags", async () => {
    // Combine: --bucket from a flag, plus extra fields from --config-json. We
    // dry-run against fs so the JSON parser path runs without touching s3.
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--config-json",
      '{"unusedExtra":"ok"}',
      "--dry-run",
      "head",
      "key"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "head",
      dryRun: true,
      keys: ["key"],
      provider: "fs",
    });
  });

  test("missing provider routes through fail() with exit 2", async () => {
    const prev = process.env.FILES_SDK_PROVIDER;
    delete process.env.FILES_SDK_PROVIDER;

    try {
      await expect(run("head", "k")).rejects.toThrow("__exit:2");
      expect(cap.exits).toEqual([2]);
      const payload = JSON.parse(cap.stderr.join(""));
      expect(payload.error.code).toBe("Invalid");
      expect(payload.error.message).toContain("--provider is required");
    } finally {
      if (prev !== undefined) {
        process.env.FILES_SDK_PROVIDER = prev;
      }
    }
  });

  test("invalid --config-json routes through fail() with exit 2", async () => {
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--config-json",
        "{bad json",
        "head",
        "k"
      )
    ).rejects.toThrow("__exit:2");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.code).toBe("Invalid");
    expect(payload.error.message).toContain("invalid JSON in --config-json");
  });

  test("invalid --config-json honors --no-json in the error it prints", async () => {
    // Regression: --config-json was parsed before the output flags were in
    // hand, so the error escaped wrap() and always printed the JSON envelope.
    for (const command of [["head", "k"], ["mcp"]]) {
      cap.stderr.length = 0;
      // eslint-disable-next-line no-await-in-loop -- each run asserts against the shared stderr capture it just reset
      await expect(
        run(
          "--provider",
          "fs",
          "--root",
          root,
          "--no-json",
          "--config-json",
          "{bad json",
          ...command
        )
      ).rejects.toThrow("__exit:2");
      expect(cap.stderr.join("")).toStartWith(
        "error (Invalid): invalid JSON in --config-json"
      );
    }
  });

  test("usage errors exit 2, not the NotFound code 1", async () => {
    // Regression: commander exits 1 on a usage error, which is the CLI's
    // NotFound / "exists → false" code — a mistyped flag on `exists` read as
    // "missing".
    await expect(
      run("--provider", "fs", "--root", root, "exists", "--bogus", "k")
    ).rejects.toThrow("__exit:2");
    expect(cap.stderr.join("")).toContain("unknown option '--bogus'");
    await expect(
      run("--provider", "fs", "--root", root, "sign-upload", "k")
    ).rejects.toThrow("__exit:2");
    expect(cap.exits).toEqual([2, 2]);
  });

  test("--metadata takes one pair per flag, so the key can follow it", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "upload",
      "--metadata",
      "team=finance",
      "report.pdf",
      "--file",
      "r.pdf",
      "--metadata",
      "quarter=q1"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      key: "report.pdf",
      metadata: { quarter: "q1", team: "finance" },
    });
    // Two pairs after one flag: the second is a stray argument, refused.
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--dry-run",
        "upload",
        "report.pdf",
        "--file",
        "r.pdf",
        "--metadata",
        "a=1",
        "b=2"
      )
    ).rejects.toThrow("__exit:2");
    expect(cap.stderr.join("")).toContain("too many arguments");
  });

  test("--help and --version still exit 0", async () => {
    await expect(run("--help")).rejects.toThrow("__exit:0");
    await expect(run("--version")).rejects.toThrow("__exit:0");
    await expect(run("head", "--help")).rejects.toThrow("__exit:0");
    expect(cap.exits).toEqual([0, 0, 0]);
  });

  test("--pretty + --no-json affect output shape", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "--pretty",
      "head",
      "k"
    );
    // Pretty JSON has at least one newline + 2-space indent
    expect(cap.stdout.join("")).toContain('"action": "head"');
  });

  test("intArg rejects non-numeric values from commander", async () => {
    // intArg() throws InvalidArgumentError, so commander reports a usage error
    // and exits 2 (a plain throw would escape it and exit 5, as a Provider
    // failure).
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--dry-run",
        "list",
        "--limit",
        "not-a-number"
      )
    ).rejects.toThrow("__exit:2");
    expect(cap.exits).toEqual([2]);
    expect(cap.stderr.join("")).toContain("expected an integer");
  });

  test("intArg rejects trailing garbage instead of truncating it", async () => {
    // `parseInt` would turn "5MB" into 5 — a 5-byte part size — silently.
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--dry-run",
        "list",
        "--limit",
        "5MB"
      )
    ).rejects.toThrow("__exit:2");
    await expect(
      run(
        "--provider",
        "fs",
        "--root",
        root,
        "--dry-run",
        "list",
        "--limit",
        "1.9"
      )
    ).rejects.toThrow("__exit:2");
  });

  test("mcp action invokes startMcpServer on the injected mcp module", async () => {
    const before = mcpStartCalls;
    await run("--provider", "fs", "--root", root, "mcp");
    expect(mcpStartCalls).toBe(before + 1);
    expect(mcpStartArgs.at(-1)).toMatchObject({ allowWrites: false });
  });

  test("mcp passes operator limits to the server", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "mcp",
      "--max-scan",
      "123",
      "--max-results",
      "5",
      "--max-result-bytes",
      "512"
    );
    expect(mcpStartArgs.at(-1)).toMatchObject({
      maxScan: 123,
      maxResults: 5,
      maxResultBytes: 512,
    });
  });

  test("mcp --allow-writes opts into mutation tools", async () => {
    await run("--provider", "fs", "--root", root, "mcp", "--allow-writes");
    expect(mcpStartArgs.at(-1)).toMatchObject({ allowWrites: true });
  });

  test("mcp --allow-writes refuses --dry-run", async () => {
    // Regression: the flag was ignored and the server's tools really wrote.
    const before = mcpStartCalls;
    const base = ["--provider", "fs", "--root", root, "--dry-run", "mcp"];

    await expect(run(...base, "--allow-writes")).rejects.toThrow("__exit:2");
    expect(mcpStartCalls).toBe(before);
    expect(JSON.parse(cap.stderr.join(""))).toMatchObject({
      error: {
        code: "Invalid",
        message: expect.stringContaining("--dry-run"),
      },
    });

    // Read-only has nothing to hold back.
    await run(...base);
    expect(mcpStartCalls).toBe(before + 1);
  });

  test("mcp --to binds an operator destination for transfer and sync", async () => {
    const destination = { provider: "fs", root };
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "mcp",
      "--allow-writes",
      "--to",
      JSON.stringify(destination)
    );
    expect(mcpStartArgs.at(-1)).toMatchObject({
      allowWrites: true,
      destination,
    });
  });

  test("mcp --to rejects non-object destination config", async () => {
    await expect(
      run("--provider", "fs", "--root", root, "mcp", "--to", "null")
    ).rejects.toThrow("__exit:2");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.message).toContain("--to must be a JSON object");
  });

  test("mcp load failure is rewrapped and routed through fail()", async () => {
    const notFound = Object.assign(new Error("nope"), {
      code: "ERR_MODULE_NOT_FOUND",
    });

    await expect(
      buildProgram(() => Promise.reject(notFound)).parseAsync([
        "bun",
        "files",
        "--provider",
        "fs",
        "--root",
        root,
        "mcp",
      ])
    ).rejects.toThrow("__exit:2");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.message).toContain("@modelcontextprotocol/sdk");
  });

  test("transfer routes through its action builder (dry-run)", async () => {
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "transfer",
      "--to",
      JSON.stringify({ provider: "fs", root }),
      "--prefix",
      "p/",
      "--concurrency",
      "4",
      "--no-overwrite"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "transfer",
      dryRun: true,
      overwrite: false,
      prefix: "p/",
      to: "fs",
    });
  });

  test("sync routes its flags through the builder and mirrors with prune", async () => {
    const dest = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-syncdst-")
    );

    tmpDirs.push(dest);
    await fsp.mkdir(path.join(root, "data"), { recursive: true });
    await fsp.writeFile(path.join(root, "data/a.txt"), "alpha");
    await fsp.mkdir(path.join(dest, "data"), { recursive: true });
    await fsp.writeFile(path.join(dest, "data/stale.txt"), "gone");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "sync",
      "--to",
      JSON.stringify({ provider: "fs", root: dest }),
      "--prefix",
      "data/",
      "--dest-prefix",
      "data/",
      "--prune",
      "--compare",
      "size",
      "--concurrency",
      "2",
      "--limit",
      "50"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      deleted: ["data/stale.txt"],
      uploaded: ["data/a.txt"],
    });
    expect(existsSync(path.join(dest, "data/stale.txt"))).toBe(false);
    expect(await fsp.readFile(path.join(dest, "data/a.txt"), "utf-8")).toBe(
      "alpha"
    );
  });

  test("conditional flags route through the upload/download/delete/copy builders", async () => {
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "payload");
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "upload",
      "k",
      "--file",
      local,
      "--if-match",
      "abc"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "upload",
      condition: { etag: "abc", type: "replace" },
    });
    cap.stdout.length = 0;

    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "download",
      "k",
      "--out",
      local,
      "--if-match",
      "abc"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "download",
      condition: { etag: "abc" },
    });
    cap.stdout.length = 0;

    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "delete",
      "k",
      "--if-match",
      "abc"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "delete",
      condition: { etag: "abc" },
    });
    cap.stdout.length = 0;

    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "copy",
      "a",
      "b",
      "--if-match",
      "src",
      "--dest-if-match",
      "dst"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "copy",
      condition: {
        destination: { etag: "dst", type: "replace" },
        source: { etag: "src" },
      },
    });
  });

  test("upload/download new flags route through their builders", async () => {
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "payload");
    // --multipart + --part-size flow through the upload builder
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "upload",
      "k",
      "--file",
      local,
      "--multipart",
      "--part-size",
      "1024"
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "upload",
      multipart: { partSize: 1024 },
    });
    cap.stdout.length = 0;
    // download --range + many-key/--out-dir flow through the download builder
    await run(
      "--provider",
      "fs",
      "--root",
      root,
      "--dry-run",
      "download",
      "a",
      "b",
      "--out-dir",
      root
    );
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "download",
      keys: ["a", "b"],
    });
  });
});
