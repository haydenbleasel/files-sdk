import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";

import {
  runCapabilities,
  runCopy,
  runDelete,
  runDownload,
  runExists,
  runHead,
  runList,
  runMove,
  runSearch,
  runSignUpload,
  runSync,
  runTransfer,
  runUpload,
  runUrl,
} from "../src/cli/commands.js";
import type { CommonRunOpts } from "../src/cli/commands.js";
import { FilesError } from "../src/internal/errors.js";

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
  const realStdout = Object.getOwnPropertyDescriptor(process, "stdout");
  const origErr = process.stderr.write.bind(process.stderr) as WriteFn;
  const origExit = process.exit.bind(process) as ExitFn;
  const origExitCode = process.exitCode;

  // A stream per test, since `--stdout` ends the one it writes to.
  Object.defineProperty(process, "stdout", {
    configurable: true,
    value: new Writable({
      write(chunk, _encoding, done) {
        stdout.push(toStr(chunk));
        done();
      },
    }),
  });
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
      Object.defineProperty(process, "stdout", realStdout ?? {});
      (process.stderr as { write: WriteFn }).write = origErr;
      (process as { exit: ExitFn }).exit = origExit;
      // Commands signal failure via process.exitCode (so stdout can drain);
      // reset it or a test's failure code would leak into the runner's own.
      // Bun ignores assigning `undefined` here, so reset to 0 explicitly.
      process.exitCode = origExitCode ?? 0;
    },
    stderr,
    stdout,
  };
};

/** The exit code a command signalled via `process.exitCode`, then reset. */
const takeExitCode = (): number => {
  const code = typeof process.exitCode === "number" ? process.exitCode : 0;
  // Bun ignores assigning `undefined` to process.exitCode; reset with 0.
  process.exitCode = 0;

  return code;
};

const lastJson = (chunks: string[]): Record<string, unknown> => {
  const lines = chunks.join("").trim().split("\n");

  return JSON.parse(lines.at(-1) ?? "") as Record<string, unknown>;
};

const tmpDirs: string[] = [];

const makeRoot = async (): Promise<string> => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-cmd-"));
  tmpDirs.push(dir);

  return dir;
};

let root: string;
let cap: Capture;

const baseOpts = (overrides: Partial<CommonRunOpts> = {}): CommonRunOpts => ({
  dryRun: false,
  global: { provider: "fs", root },
  json: true,
  pretty: false,
  verbose: false,
  ...overrides,
});

beforeEach(async () => {
  root = await makeRoot();
  cap = capture();
});

afterEach(async () => {
  cap.restore();
  await Promise.all(
    tmpDirs.splice(0).map((d) => fsp.rm(d, { force: true, recursive: true }))
  );
});

const expectRefusedDryOrNot = async (
  message: string,
  run: (opts: ReturnType<typeof baseOpts>) => Promise<void>
): Promise<void> => {
  const refusal = {
    code: "Invalid",
    message: expect.stringContaining(message),
  };

  await expect(run(baseOpts({ dryRun: true }))).rejects.toMatchObject(refusal);
  await expect(run(baseOpts())).rejects.toMatchObject(refusal);
};

describe("cli/commands dry-run", () => {
  test("upload prints {action, dryRun, provider, key, source}", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      cacheControl: "no-cache",
      contentType: "text/plain",
      file: "./local.txt",
      key: "k",
      metadata: ["a=1", "b=two"],
    });
    expect(lastJson(cap.stdout)).toEqual({
      action: "upload",
      cacheControl: "no-cache",
      contentType: "text/plain",
      dryRun: true,
      key: "k",
      metadata: { a: "1", b: "two" },
      provider: "fs",
      source: "./local.txt",
    });
  });

  test("upload dry-run echoes the content type inferred from the key", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      file: "./local.bin",
      key: "reports/q1.pdf",
    });
    expect(lastJson(cap.stdout).contentType).toBe("application/pdf");
  });

  test("upload with --stdin reports source=<stdin>", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      key: "k",
      stdin: true,
    });
    expect(lastJson(cap.stdout).source).toBe("<stdin>");
  });

  test("download dry-run prints dest=<stdout> when --stdout", async () => {
    await runDownload({
      ...baseOpts({ dryRun: true }),
      keys: ["k"],
      stdout: true,
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "download",
      dest: "<stdout>",
      dryRun: true,
      key: "k",
      provider: "fs",
    });
  });

  test("head / exists / delete dry-runs name the action", async () => {
    await runHead({ ...baseOpts({ dryRun: true }), keys: ["k"] });
    expect(lastJson(cap.stdout).action).toBe("head");
    cap.stdout.length = 0;

    await runExists({ ...baseOpts({ dryRun: true }), keys: ["k"] });
    expect(lastJson(cap.stdout).action).toBe("exists");
    cap.stdout.length = 0;

    await runDelete({ ...baseOpts({ dryRun: true }), keys: ["k"] });
    expect(lastJson(cap.stdout).action).toBe("delete");
  });

  test("copy dry-run echoes from/to", async () => {
    await runCopy({
      ...baseOpts({ dryRun: true }),
      from: "a",
      to: "b",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "copy",
      from: "a",
      to: "b",
    });
  });

  test("move dry-run echoes from/to", async () => {
    await runMove({
      ...baseOpts({ dryRun: true }),
      from: "a",
      to: "b",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "move",
      from: "a",
      to: "b",
    });
  });

  test("list dry-run echoes prefix/cursor/limit", async () => {
    await runList({
      ...baseOpts({ dryRun: true }),
      cursor: "c",
      limit: 10,
      prefix: "p/",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "list",
      cursor: "c",
      limit: 10,
      prefix: "p/",
    });
  });

  test("list dry-run echoes delimiter", async () => {
    await runList({
      ...baseOpts({ dryRun: true }),
      delimiter: "/",
      prefix: "p/",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "list",
      delimiter: "/",
      prefix: "p/",
    });
  });

  test("search dry-run echoes the resolved match mode and pattern", async () => {
    await runSearch({
      ...baseOpts({ dryRun: true }),
      maxResults: 5,
      pattern: "docs/*.pdf",
      prefix: "docs/",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "search",
      match: "glob",
      maxResults: 5,
      pattern: "docs/*.pdf",
      prefix: "docs/",
    });
  });

  test("upload --dir dry-run echoes and checks the per-file options", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      cacheControl: "no-store",
      contentType: "image/png",
      dir: "./build",
      metadata: ["team=web"],
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      cacheControl: "no-store",
      contentType: "image/png",
      dir: "./build",
      metadata: { team: "web" },
    });

    await expect(
      runUpload({
        ...baseOpts({ dryRun: true }),
        dir: "./build",
        metadata: ["no-equals"],
      })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("search dry-run resolves --regex to match: regex", async () => {
    await runSearch({
      ...baseOpts({ dryRun: true }),
      pattern: "\\.pdf$",
      regex: true,
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "search",
      match: "regex",
      pattern: "\\.pdf$",
    });
  });

  test("url dry-run echoes expiresIn and disposition", async () => {
    await runUrl({
      ...baseOpts({ dryRun: true }),
      expiresIn: 60,
      key: "k",
      responseContentDisposition: "attachment",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "url",
      expiresIn: 60,
      key: "k",
      responseContentDisposition: "attachment",
    });
  });

  test("sign-upload dry-run echoes all knobs", async () => {
    await runSignUpload({
      ...baseOpts({ dryRun: true }),
      contentType: "image/png",
      expiresIn: 30,
      key: "k",
      maxSize: 1024,
      minSize: 1,
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "sign-upload",
      contentType: "image/png",
      expiresIn: 30,
      key: "k",
      maxSize: 1024,
      minSize: 1,
    });
  });

  test("sign-upload rejects non-positive expires-in before any I/O", async () => {
    await expect(
      runSignUpload({
        ...baseOpts({ dryRun: true }),
        expiresIn: 0,
        key: "k",
      })
    ).rejects.toBeInstanceOf(FilesError);
  });
});

const uploadFile = async (
  key: string,
  body: string,
  file: string
): Promise<void> => {
  await fsp.writeFile(file, body);
  await runUpload({ ...baseOpts(), file, key });
};

describe("cli/commands real (fs adapter)", () => {
  test("upload from --file writes through to the fs root", async () => {
    const local = path.join(root, "input.txt");
    await uploadFile("docs/note.txt", "hello fs", local);

    const written = await fsp.readFile(
      path.join(root, "docs/note.txt"),
      "utf-8"
    );

    expect(written).toBe("hello fs");
    const result = lastJson(cap.stdout);
    expect(result.key).toBe("docs/note.txt");
    expect(result.size).toBe("hello fs".length);
  });

  test("single-key upload infers the content type from the key", async () => {
    // A single upload always streams its body, so without inference the
    // object would be stored as application/octet-stream.
    const local = path.join(root, "input.bin");
    await uploadFile("data/report.json", '{"ok":true}', local);
    cap.stdout.length = 0;
    await runHead({ ...baseOpts(), keys: ["data/report.json"] });
    expect(lastJson(cap.stdout).contentType).toBe("application/json");
  });

  test("single-key upload keeps an explicit --content-type", async () => {
    const local = path.join(root, "input.bin");
    await fsp.writeFile(local, "<p>hi</p>");
    await runUpload({
      ...baseOpts(),
      contentType: "text/plain",
      file: local,
      key: "page.html",
    });
    cap.stdout.length = 0;
    await runHead({ ...baseOpts(), keys: ["page.html"] });
    expect(lastJson(cap.stdout).contentType).toBe("text/plain");
  });

  test("head returns metadata JSON for an existing key", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("h.txt", "abcd", local);
    cap.stdout.length = 0;
    await runHead({ ...baseOpts(), keys: ["h.txt"] });
    expect(lastJson(cap.stdout)).toMatchObject({ key: "h.txt", size: 4 });
  });

  test("head returns a structured { results } result for many keys", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("hm-a.txt", "aa", local);
    await uploadFile("hm-b.txt", "bbbb", local);
    cap.stdout.length = 0;
    await runHead({ ...baseOpts(), keys: ["hm-a.txt", "hm-b.txt"] });
    const out = lastJson(cap.stdout) as { results: { key: string }[] };
    expect(out.results.map((f) => f.key)).toEqual(["hm-a.txt", "hm-b.txt"]);
    expect(out).not.toHaveProperty("errors");
    expect(cap.exits).toEqual([]);
  });

  test("head (many) reports per-key errors and exits non-zero", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("hp.txt", "x", local);
    cap.stdout.length = 0;
    await runHead({ ...baseOpts(), keys: ["hp.txt", "nope.txt"] });

    const out = lastJson(cap.stdout) as {
      errors: { key: string }[];
      results: { key: string }[];
    };

    expect(out.results.map((f) => f.key)).toEqual(["hp.txt"]);
    expect(out.errors.map((e) => e.key)).toEqual(["nope.txt"]);
    // NotFound maps to exit code 1, signalled via process.exitCode so
    // stdout can drain before the process ends.
    expect(takeExitCode()).toBe(1);
  });

  test("exists prints true for present key and does not exit", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("present", "z", local);
    cap.stdout.length = 0;
    await runExists({ ...baseOpts(), keys: ["present"] });
    expect(lastJson(cap.stdout)).toEqual({ exists: true, key: "present" });
    expect(cap.exits).toEqual([]);
  });

  test("exists exits 1 when key is missing", async () => {
    await runExists({ ...baseOpts(), keys: ["missing"] });
    expect(takeExitCode()).toBe(1);
    expect(lastJson(cap.stdout)).toEqual({ exists: false, key: "missing" });
  });

  test("exists (many) splits existing/missing and exits 1 if any missing", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("ex-a.txt", "a", local);
    await uploadFile("ex-b.txt", "b", local);
    cap.stdout.length = 0;
    await runExists({
      ...baseOpts(),
      keys: ["ex-a.txt", "gone.txt", "ex-b.txt"],
    });
    expect(lastJson(cap.stdout)).toEqual({
      existing: ["ex-a.txt", "ex-b.txt"],
      missing: ["gone.txt"],
    });
    expect(takeExitCode()).toBe(1);
  });

  test("exists (many) exits 0 when every key exists", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("all-a.txt", "a", local);
    await uploadFile("all-b.txt", "b", local);
    cap.stdout.length = 0;
    await runExists({ ...baseOpts(), keys: ["all-a.txt", "all-b.txt"] });
    expect(lastJson(cap.stdout)).toEqual({
      existing: ["all-a.txt", "all-b.txt"],
      missing: [],
    });
    expect(cap.exits).toEqual([]);
  });

  test("exists (many) lets a hard error's exit code win over a missing key", async () => {
    // "../escape" is rejected by the fs adapter (Provider → exit 2); that
    // must not be downgraded to exit 1 just because another key is absent.
    await runExists({ ...baseOpts(), keys: ["missing.txt", "../escape"] });
    const out = lastJson(cap.stdout);
    expect(out.missing).toEqual(["missing.txt"]);
    expect((out.errors as { key: string }[]).map((e) => e.key)).toEqual([
      "../escape",
    ]);
    expect(takeExitCode()).toBe(2);
  });

  test("delete removes the underlying file", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("gone.txt", "x", local);
    cap.stdout.length = 0;
    await runDelete({ ...baseOpts(), keys: ["gone.txt"] });
    expect(lastJson(cap.stdout)).toEqual({ deleted: true, key: "gone.txt" });
    await expect(fsp.access(path.join(root, "gone.txt"))).rejects.toThrow();
  });

  test("delete removes many keys and returns a structured result", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("m-a.txt", "a", local);
    await uploadFile("m-b.txt", "b", local);
    cap.stdout.length = 0;
    await runDelete({ ...baseOpts(), keys: ["m-a.txt", "m-b.txt"] });
    expect(lastJson(cap.stdout)).toEqual({ results: ["m-a.txt", "m-b.txt"] });
    await expect(fsp.access(path.join(root, "m-a.txt"))).rejects.toThrow();
    await expect(fsp.access(path.join(root, "m-b.txt"))).rejects.toThrow();
  });

  test("copy duplicates the object server-side", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("src.txt", "data", local);
    cap.stdout.length = 0;
    await runCopy({ ...baseOpts(), from: "src.txt", to: "dst.txt" });
    expect(lastJson(cap.stdout)).toEqual({
      copied: true,
      from: "src.txt",
      to: "dst.txt",
    });
    const contents = await fsp.readFile(path.join(root, "dst.txt"), "utf-8");
    expect(contents).toBe("data");
  });

  test("move renames the object, removing the source", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("from.txt", "payload", local);
    cap.stdout.length = 0;
    await runMove({ ...baseOpts(), from: "from.txt", to: "to.txt" });
    expect(lastJson(cap.stdout)).toEqual({
      from: "from.txt",
      moved: true,
      to: "to.txt",
    });
    const contents = await fsp.readFile(path.join(root, "to.txt"), "utf-8");
    expect(contents).toBe("payload");
    await expect(fsp.access(path.join(root, "from.txt"))).rejects.toThrow();
  });

  test("list returns sorted items under a prefix", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("docs/a", "a", local);
    await uploadFile("docs/b", "bb", local);
    await uploadFile("other", "c", local);
    cap.stdout.length = 0;
    await runList({ ...baseOpts(), prefix: "docs/" });

    const out = lastJson(cap.stdout) as {
      items: { key: string }[];
    };

    expect(out.items.map((i) => i.key)).toEqual(["docs/a", "docs/b"]);
  });

  test("search returns keys matching a glob", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("s/a.pdf", "a", local);
    await uploadFile("s/b.txt", "b", local);
    await uploadFile("s/c.pdf", "c", local);
    cap.stdout.length = 0;
    await runSearch({ ...baseOpts(), pattern: "s/*.pdf" });
    const out = lastJson(cap.stdout) as { items: { key: string }[] };
    expect(out.items.map((i) => i.key).toSorted()).toEqual([
      "s/a.pdf",
      "s/c.pdf",
    ]);
  });

  test("a dry run refuses the flags the real run refuses", async () => {
    await expectRefusedDryOrNot("expected --file", (opts) =>
      runUpload({ ...opts, key: "k" })
    );
    await expectRefusedDryOrNot("expected --out <path>", (opts) =>
      runDownload({ ...opts, keys: ["k"] })
    );
    await expectRefusedDryOrNot("expected --out-dir", (opts) =>
      runDownload({ ...opts, keys: ["a", "b"] })
    );
    await expectRefusedDryOrNot("use --out-dir for many", (opts) =>
      runDownload({ ...opts, keys: ["a", "b"], out: "x" })
    );
    await expectRefusedDryOrNot("--range is only supported", (opts) =>
      runDownload({ ...opts, keys: ["a"], outDir: "o", range: "0-1" })
    );
    await expectRefusedDryOrNot("pass one, not both", (opts) =>
      runList({ ...opts, all: true, delimiter: "/" })
    );
    expect(cap.stdout).toEqual([]);
  });

  test("search refuses --regex with a different --match", async () => {
    // Regression: --regex silently won.
    for (const dry of [true, false]) {
      // eslint-disable-next-line no-await-in-loop -- both runs share the captured stdout
      await expect(
        runSearch({
          ...baseOpts({ dryRun: dry }),
          match: "exact",
          pattern: "a.txt",
          regex: true,
        })
      ).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringContaining("--match exact"),
      });
    }

    // Saying the same thing twice is fine.
    await runSearch({
      ...baseOpts({ dryRun: true }),
      match: "regex",
      pattern: "a",
      regex: true,
    });
    expect(lastJson(cap.stdout)).toMatchObject({ match: "regex" });
  });

  test("search --regex matches by regular expression", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("r/one.log", "1", local);
    await uploadFile("r/two.txt", "2", local);
    cap.stdout.length = 0;
    await runSearch({
      ...baseOpts(),
      pattern: "\\.log$",
      prefix: "r/",
      regex: true,
    });
    const out = lastJson(cap.stdout) as { items: { key: string }[] };
    expect(out.items.map((i) => i.key)).toEqual(["r/one.log"]);
  });

  test("search honors --max-results", async () => {
    const local = path.join(root, "in.txt");

    for (const name of ["m/1.txt", "m/2.txt", "m/3.txt"]) {
      // eslint-disable-next-line no-await-in-loop -- uploads reuse one shared local scratch file
      await uploadFile(name, "x", local);
    }

    cap.stdout.length = 0;
    await runSearch({ ...baseOpts(), maxResults: 2, pattern: "m/*.txt" });
    const out = lastJson(cap.stdout) as { items: { key: string }[] };
    expect(out.items).toHaveLength(2);
  });

  test("url returns a file:// URL by default for the fs adapter", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("u.txt", "u", local);
    cap.stdout.length = 0;
    await runUrl({ ...baseOpts(), key: "u.txt" });
    const out = lastJson(cap.stdout) as { key: string; url: string };
    expect(out.key).toBe("u.txt");
    expect(out.url.startsWith("file://")).toBe(true);
  });

  test("capabilities prints the fs adapter's capability snapshot", async () => {
    await runCapabilities(baseOpts());
    // fs copies locally and reads ranges, but file:// URLs aren't signed.
    expect(lastJson(cap.stdout)).toMatchObject({
      rangeRead: true,
      serverSideCopy: true,
      signedUrl: { supported: false },
      uploadProgress: false,
    });
  });

  test("sign-upload reports unsupported fs signing", async () => {
    cap.stdout.length = 0;
    await expect(
      runSignUpload({
        ...baseOpts({
          global: {
            provider: "fs",
            root,
            urlBaseUrl: "http://localhost:3000/upload",
          },
        }),
        expiresIn: 60,
        key: "up.bin",
      })
    ).rejects.toMatchObject({ code: "Unsupported" });
  });

  test("download with --out writes file and emits metadata JSON to stdout", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("d.txt", "downloaded", local);
    const dest = path.join(root, "out.bin");
    cap.stdout.length = 0;
    await runDownload({ ...baseOpts(), keys: ["d.txt"], out: dest });
    expect(await fsp.readFile(dest, "utf-8")).toBe("downloaded");
    const out = lastJson(cap.stdout) as { key: string; size: number };
    expect(out.key).toBe("d.txt");
    expect(out.size).toBe("downloaded".length);
  });

  test("download with --stdout --verbose emits body to stdout and JSON metadata to stderr", async () => {
    const local = path.join(root, "in.txt");
    await uploadFile("v.txt", "verbose-body", local);
    cap.stdout.length = 0;
    cap.stderr.length = 0;
    await runDownload({
      ...baseOpts({ verbose: true }),
      keys: ["v.txt"],
      stdout: true,
    });
    // Body should land on stdout untouched (raw stream, no JSON wrapper).
    expect(cap.stdout.join("")).toContain("verbose-body");

    // Metadata envelope should land on stderr so it doesn't pollute the byte
    // stream — same JSON shape as the `--out` path emits to stdout.
    const meta = JSON.parse(cap.stderr.join("").trim()) as {
      key: string;
      size: number;
    };

    expect(meta.key).toBe("v.txt");
    expect(meta.size).toBe("verbose-body".length);
  });

  test("download with --stdout --verbose --no-json writes pretty metadata to stderr", async () => {
    // --no-json (`json: false`) flips the stderr formatter from compact JSON
    // to a two-space pretty-printed envelope — humans get readable output,
    // machines opt in via --json (the default).
    const local = path.join(root, "in.txt");
    await uploadFile("v2.txt", "x", local);
    cap.stdout.length = 0;
    cap.stderr.length = 0;
    await runDownload({
      ...baseOpts({ json: false, verbose: true }),
      keys: ["v2.txt"],
      stdout: true,
    });
    expect(cap.stdout.join("")).toContain("x");
    // Pretty JSON has indented "key":  prefixed with two spaces.
    expect(cap.stderr.join("")).toContain('  "key": "v2.txt"');
  });
});

describe("cli/commands conditional flags", () => {
  test("upload / download / delete / copy dry-runs echo the resolved condition", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      file: "./local.txt",
      ifNoneMatch: true,
      key: "k",
    });
    expect(lastJson(cap.stdout).condition).toEqual({ type: "create" });
    cap.stdout.length = 0;

    await runUpload({
      ...baseOpts({ dryRun: true }),
      file: "./local.txt",
      ifMatch: "abc",
      key: "k",
    });
    expect(lastJson(cap.stdout).condition).toEqual({
      etag: "abc",
      type: "replace",
    });
    cap.stdout.length = 0;

    await runDownload({
      ...baseOpts({ dryRun: true }),
      ifMatch: "abc",
      keys: ["k"],
      out: "./k",
    });
    expect(lastJson(cap.stdout).condition).toEqual({ etag: "abc" });
    cap.stdout.length = 0;

    await runDelete({
      ...baseOpts({ dryRun: true }),
      ifMatch: "abc",
      keys: ["k"],
    });
    expect(lastJson(cap.stdout).condition).toEqual({ etag: "abc" });
    cap.stdout.length = 0;

    await runCopy({
      ...baseOpts({ dryRun: true }),
      from: "a",
      ifMatch: "src",
      ifNoneMatch: true,
      to: "b",
    });
    expect(lastJson(cap.stdout).condition).toEqual({
      destination: { type: "create" },
      source: { etag: "src" },
    });
    cap.stdout.length = 0;

    await runCopy({
      ...baseOpts({ dryRun: true }),
      destIfMatch: "dst",
      from: "a",
      ifMatch: "src",
      to: "b",
    });
    expect(lastJson(cap.stdout).condition).toEqual({
      destination: { etag: "dst", type: "replace" },
      source: { etag: "src" },
    });
  });

  test("contradictory, partial, and bulk conditional flags are rejected before any I/O", async () => {
    await expect(
      runUpload({
        ...baseOpts({ dryRun: true }),
        file: "./x",
        ifMatch: "abc",
        ifNoneMatch: true,
        key: "k",
      })
    ).rejects.toThrow(/mutually exclusive/u);
    await expect(
      runUpload({ ...baseOpts({ dryRun: true }), dir: root, ifNoneMatch: true })
    ).rejects.toThrow(/single key/u);
    await expect(
      runDownload({
        ...baseOpts({ dryRun: true }),
        ifMatch: "abc",
        keys: ["a", "b"],
        outDir: root,
      })
    ).rejects.toThrow(/single key/u);
    await expect(
      runDelete({
        ...baseOpts({ dryRun: true }),
        ifMatch: "abc",
        keys: ["a", "b"],
      })
    ).rejects.toThrow(/single key/u);
    // A conditional copy needs both halves.
    await expect(
      runCopy({
        ...baseOpts({ dryRun: true }),
        from: "a",
        ifMatch: "src",
        to: "b",
      })
    ).rejects.toThrow(/--if-none-match or --dest-if-match/u);
    await expect(
      runCopy({
        ...baseOpts({ dryRun: true }),
        from: "a",
        ifNoneMatch: true,
        to: "b",
      })
    ).rejects.toThrow(/--if-match/u);
    await expect(
      runCopy({
        ...baseOpts({ dryRun: true }),
        destIfMatch: "dst",
        from: "a",
        ifMatch: "src",
        ifNoneMatch: true,
        to: "b",
      })
    ).rejects.toThrow(/mutually exclusive/u);
    expect(cap.stdout).toHaveLength(0);
  });

  test("a condition reaches the SDK and fails closed on an adapter without native support", async () => {
    // The fs adapter has no conditional primitives, so every predicate must
    // surface as the SDK's fail-closed error — proof the flag was forwarded
    // rather than dropped into an unconditional call.
    const local = path.join(root, "in.txt");
    await fsp.writeFile(local, "payload");
    await expect(
      runUpload({ ...baseOpts(), file: local, ifNoneMatch: true, key: "k" })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(fsp.stat(path.join(root, "k"))).rejects.toThrow();

    await runUpload({ ...baseOpts(), file: local, key: "k" });
    await expect(
      runDownload({ ...baseOpts(), ifMatch: "abc", keys: ["k"], stdout: true })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      runDelete({ ...baseOpts(), ifMatch: "abc", keys: ["k"] })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    await expect(
      runCopy({
        ...baseOpts(),
        from: "k",
        ifMatch: "abc",
        ifNoneMatch: true,
        to: "k2",
      })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    // The unconditional object is untouched and no copy was made.
    expect(await fsp.readFile(path.join(root, "k"), "utf-8")).toBe("payload");
    await expect(fsp.stat(path.join(root, "k2"))).rejects.toThrow();
  });
});

// Write the upload source OUTSIDE the fs root — a file under the root would
// itself show up as a stray object key in list/transfer results.
const writeObject = async (key: string, body: string): Promise<void> => {
  const src = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-src-"));
  tmpDirs.push(src);
  const file = path.join(src, "body");
  await fsp.writeFile(file, body);
  await runUpload({ ...baseOpts(), file, key });
  cap.stdout.length = 0;
};

describe("cli/commands new surface", () => {
  test("upload --multipart dry-run echoes multipart: true", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      file: "./local.bin",
      key: "k",
      multipart: true,
    });
    expect(lastJson(cap.stdout).multipart).toBe(true);
  });

  test("upload --part-size implies multipart object in dry-run", async () => {
    await runUpload({
      ...baseOpts({ dryRun: true }),
      file: "./local.bin",
      key: "k",
      multipartConcurrency: 2,
      partSize: 1024,
    });
    expect(lastJson(cap.stdout).multipart).toEqual({
      concurrency: 2,
      partSize: 1024,
    });
  });

  test("upload with neither key nor --dir throws", async () => {
    await expect(runUpload({ ...baseOpts() })).rejects.toThrow(FilesError);
  });

  test("upload --dir rejects a stray key/--file/--stdin", async () => {
    await expect(
      runUpload({ ...baseOpts(), dir: root, key: "k" })
    ).rejects.toThrow(FilesError);
  });

  test("upload --dir dry-run echoes the dir without walking", async () => {
    await runUpload({ ...baseOpts({ dryRun: true }), dir: "/nope" });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "upload",
      dir: "/nope",
      dryRun: true,
    });
  });

  test("upload --dir uploads a tree, inferring content types", async () => {
    const localDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dir-")
    );

    tmpDirs.push(localDir);
    await fsp.mkdir(path.join(localDir, "sub"), { recursive: true });
    await fsp.writeFile(path.join(localDir, "a.json"), '{"x":1}');
    await fsp.writeFile(path.join(localDir, "sub", "b.txt"), "hello");
    await runUpload({ ...baseOpts(), dir: localDir });

    const out = lastJson(cap.stdout) as {
      results: { key: string; contentType: string }[];
    };

    expect(out.results.map((u) => u.key)).toEqual(["a.json", "sub/b.txt"]);
    expect(out.results[0]?.contentType).toBe("application/json");
    expect(await fsp.readFile(path.join(root, "sub/b.txt"), "utf-8")).toBe(
      "hello"
    );
  });

  test("download --range slices a single key", async () => {
    await writeObject("r.txt", "downloaded");
    const dest = path.join(root, "slice.bin");
    await runDownload({
      ...baseOpts(),
      keys: ["r.txt"],
      out: dest,
      range: "0-3",
    });
    expect(await fsp.readFile(dest, "utf-8")).toBe("down");
  });

  test("download --range dry-run echoes the parsed range", async () => {
    await runDownload({
      ...baseOpts({ dryRun: true }),
      keys: ["k"],
      range: "10-20",
      stdout: true,
    });
    expect(lastJson(cap.stdout).range).toEqual({ end: 20, start: 10 });
  });

  test("download many --out-dir writes each key under the dir", async () => {
    await writeObject("docs/a.txt", "AAA");
    await writeObject("docs/b.txt", "BBBB");
    const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-out-"));
    tmpDirs.push(outDir);
    await runDownload({
      ...baseOpts(),
      keys: ["docs/a.txt", "docs/b.txt"],
      outDir,
    });
    const out = lastJson(cap.stdout) as { results: { key: string }[] };
    expect(out.results.map((d) => d.key).toSorted()).toEqual([
      "docs/a.txt",
      "docs/b.txt",
    ]);
    expect(await fsp.readFile(path.join(outDir, "docs/a.txt"), "utf-8")).toBe(
      "AAA"
    );
  });

  test("download many reports per-key errors and exits non-zero", async () => {
    await writeObject("ok.txt", "present");
    const outDir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-out-"));
    tmpDirs.push(outDir);
    await runDownload({ ...baseOpts(), keys: ["ok.txt", "gone.txt"], outDir });

    const out = lastJson(cap.stdout) as {
      errors: { key: string }[];
      results: { key: string }[];
    };

    expect(out.results.map((d) => d.key)).toEqual(["ok.txt"]);
    expect(out.errors.map((e) => e.key)).toEqual(["gone.txt"]);
    expect(takeExitCode()).toBe(1);
  });

  test("download many reports a local write failure and keeps going", async () => {
    // Regression: the first key that couldn't be written threw, so the rest
    // were never written and nothing was reported.
    await writeObject("a.txt", "a");
    await writeObject("dir/b.txt", "b");
    await writeObject("c.txt", "c");
    const outDir = await makeRoot();
    await fsp.mkdir(path.join(outDir, "a.txt"));
    await fsp.writeFile(path.join(outDir, "dir"), "a file in the way");

    await runDownload({
      ...baseOpts(),
      keys: ["a.txt", "gone.txt", "dir/b.txt", "c.txt"],
      outDir,
    });

    expect(lastJson(cap.stdout)).toMatchObject({
      errors: [
        { error: { code: "Invalid" }, key: "a.txt" },
        { error: { code: "NotFound" }, key: "gone.txt" },
        { error: { code: "Invalid" }, key: "dir/b.txt" },
      ],
      results: [{ key: "c.txt" }],
    });
    expect(await fsp.readFile(path.join(outDir, "c.txt"), "utf-8")).toBe("c");
    expect(takeExitCode()).toBe(2);
  });

  test("download many refuses a second key for the same local file", async () => {
    await writeObject("a.txt", "a");
    const outDir = await makeRoot();

    await runDownload({
      ...baseOpts(),
      keys: ["a.txt", "./a.txt", "a.txt"],
      outDir,
    });

    expect(lastJson(cap.stdout)).toMatchObject({
      errors: [{ error: { code: "Invalid" }, key: "./a.txt" }],
      results: [{ key: "a.txt" }, { key: "a.txt" }],
    });
    expect(takeExitCode()).toBe(2);
  });

  test("download many --stop-on-error stops at a local write failure", async () => {
    await writeObject("a.txt", "a");
    await writeObject("b.txt", "b");
    const outDir = await makeRoot();
    await fsp.mkdir(path.join(outDir, "a.txt"));

    await runDownload({
      ...baseOpts(),
      keys: ["a.txt", "b.txt"],
      outDir,
      stopOnError: true,
    });

    expect(lastJson(cap.stdout)).toMatchObject({
      errors: [{ error: { code: "Invalid" }, key: "a.txt" }],
      results: [],
    });
    expect(await fsp.readdir(outDir)).toEqual(["a.txt"]);
    expect(takeExitCode()).toBe(2);
  });

  test("sync --prune stays under a destination keyPrefix", async () => {
    // Regression: `keyPrefix` was dropped, so the mirror wrote to the
    // destination's root and pruned everything outside the prefix.
    await writeObject("new.txt", "new");
    const dest = await makeRoot();
    await fsp.mkdir(path.join(dest, "backup"));
    await fsp.writeFile(path.join(dest, "backup", "old.txt"), "old");
    await fsp.writeFile(path.join(dest, "keep.txt"), "keep");

    await runSync({
      ...baseOpts(),
      prune: true,
      to: JSON.stringify({ keyPrefix: "backup", provider: "fs", root: dest }),
    });

    expect(lastJson(cap.stdout)).toMatchObject({
      deleted: ["old.txt"],
      uploaded: ["new.txt"],
    });
    expect(await fsp.readFile(path.join(dest, "keep.txt"), "utf-8")).toBe(
      "keep"
    );
    expect(
      await fsp.readFile(path.join(dest, "backup", "new.txt"), "utf-8")
    ).toBe("new");
  });

  test("download many dry-run echoes keys + outDir", async () => {
    await runDownload({
      ...baseOpts({ dryRun: true }),
      keys: ["a", "b"],
      outDir: "/out",
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "download",
      keys: ["a", "b"],
      outDir: "/out",
    });
  });

  test("download many rejects --out / --range / missing --out-dir", async () => {
    await expect(
      runDownload({ ...baseOpts(), keys: ["a", "b"], out: "/x" })
    ).rejects.toThrow(/single key/u);
    await expect(
      runDownload({
        ...baseOpts(),
        keys: ["a", "b"],
        outDir: "/o",
        range: "0-1",
      })
    ).rejects.toThrow(/single key/u);
    await expect(
      runDownload({ ...baseOpts(), keys: ["a", "b"] })
    ).rejects.toThrow(/out-dir/u);
  });

  test("delete many threads --concurrency / --stop-on-error", async () => {
    await writeObject("d-a.txt", "a");
    await writeObject("d-b.txt", "b");
    await runDelete({
      ...baseOpts(),
      concurrency: 1,
      keys: ["d-a.txt", "d-b.txt"],
      stopOnError: true,
    });
    expect(lastJson(cap.stdout)).toEqual({ results: ["d-a.txt", "d-b.txt"] });
  });

  test("list --all walks every page and omits the cursor", async () => {
    await writeObject("all/a", "a");
    await writeObject("all/b", "b");
    await runList({ ...baseOpts(), all: true, prefix: "all/" });

    const out = lastJson(cap.stdout) as {
      items: { key: string }[];
      cursor?: string;
    };

    expect(out.items.map((i) => i.key).toSorted()).toEqual(["all/a", "all/b"]);
    expect(out).not.toHaveProperty("cursor");
  });

  test("list --all dry-run echoes all: true", async () => {
    await runList({ ...baseOpts({ dryRun: true }), all: true });
    expect(lastJson(cap.stdout).all).toBe(true);
  });

  test("list --delimiter returns direct files in items, subfolders in prefixes", async () => {
    await writeObject("photos/cover.jpg", "x");
    await writeObject("photos/2023/a.jpg", "x");
    await writeObject("photos/2024/b.jpg", "x");
    cap.stdout.length = 0;
    await runList({ ...baseOpts(), delimiter: "/", prefix: "photos/" });

    const out = lastJson(cap.stdout) as {
      items: { key: string }[];
      prefixes?: string[];
    };

    expect(out.items.map((i) => i.key)).toEqual(["photos/cover.jpg"]);
    expect(out.prefixes?.toSorted()).toEqual(["photos/2023/", "photos/2024/"]);
  });

  test("list omits prefixes when a delimiter turns up no folders", async () => {
    await writeObject("flat/a.txt", "x");
    await writeObject("flat/b.txt", "x");
    cap.stdout.length = 0;
    await runList({ ...baseOpts(), delimiter: "/", prefix: "flat/" });
    const out = lastJson(cap.stdout) as { items: { key: string }[] };
    expect(out.items.map((i) => i.key).toSorted()).toEqual([
      "flat/a.txt",
      "flat/b.txt",
    ]);
    expect(out).not.toHaveProperty("prefixes");
  });

  test("list rejects --delimiter combined with --all before any I/O", async () => {
    await expect(
      runList({ ...baseOpts(), all: true, delimiter: "/" })
    ).rejects.toThrow(/pass one, not both/u);
  });

  test("transfer copies every object to another provider", async () => {
    await writeObject("t/a.txt", "one");
    await writeObject("t/b.txt", "two");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    await runTransfer({
      ...baseOpts(),
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    const out = lastJson(cap.stdout) as { transferred: string[] };
    expect(out.transferred.toSorted()).toEqual(["t/a.txt", "t/b.txt"]);
    expect(await fsp.readFile(path.join(destRoot, "t/a.txt"), "utf-8")).toBe(
      "one"
    );
  });

  test("transfer --no-overwrite skips keys already present", async () => {
    await writeObject("s.txt", "x");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    const to = JSON.stringify({ provider: "fs", root: destRoot });
    await runTransfer({ ...baseOpts(), to });
    cap.stdout.length = 0;
    await runTransfer({ ...baseOpts(), overwrite: false, to });
    expect(lastJson(cap.stdout)).toMatchObject({
      skipped: ["s.txt"],
      transferred: [],
    });
  });

  test("transfer dry-run validates the destination provider", async () => {
    await runTransfer({
      ...baseOpts({ dryRun: true }),
      prefix: "p/",
      to: JSON.stringify({ provider: "fs", root: "/tmp/x" }),
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      action: "transfer",
      prefix: "p/",
      to: "fs",
    });
  });

  test("transfer rejects a non-object or provider-less --to", async () => {
    await expect(runTransfer({ ...baseOpts(), to: "null" })).rejects.toThrow(
      FilesError
    );
    await expect(
      runTransfer({ ...baseOpts(), to: JSON.stringify({ root: "/x" }) })
    ).rejects.toThrow(FilesError);
  });

  test("transfer surfaces verbose per-key progress on stderr", async () => {
    await writeObject("p.txt", "data");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    cap.stderr.length = 0;
    await runTransfer({
      ...baseOpts({ verbose: true }),
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    expect(cap.stderr.join("")).toContain("transferred p.txt");
  });

  test("sync mirrors new objects to another provider", async () => {
    await writeObject("m/a.txt", "one");
    await writeObject("m/b.txt", "two");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    await runSync({
      ...baseOpts(),
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    const out = lastJson(cap.stdout) as { uploaded: string[] };
    expect(out.uploaded.toSorted()).toEqual(["m/a.txt", "m/b.txt"]);
    expect(await fsp.readFile(path.join(destRoot, "m/a.txt"), "utf-8")).toBe(
      "one"
    );
  });

  test("sync --prune deletes destination keys absent from the source", async () => {
    await writeObject("keep.txt", "fresh");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    await fsp.writeFile(path.join(destRoot, "stale.txt"), "gone");
    await runSync({
      ...baseOpts(),
      prune: true,
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      deleted: ["stale.txt"],
      uploaded: ["keep.txt"],
    });
    expect(existsSync(path.join(destRoot, "stale.txt"))).toBe(false);
  });

  test("sync --compare size skips destination objects of the same length", async () => {
    await writeObject("s.txt", "alpha");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    // Same length as the source body, different bytes.
    await fsp.writeFile(path.join(destRoot, "s.txt"), "OLD!!");
    await runSync({
      ...baseOpts(),
      compare: "size",
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      skipped: ["s.txt"],
      uploaded: [],
    });
    // Skipped, not overwritten.
    expect(await fsp.readFile(path.join(destRoot, "s.txt"), "utf-8")).toBe(
      "OLD!!"
    );
  });

  test("sync dry-run returns the real plan from both sides without mutating", async () => {
    await writeObject("new.txt", "n");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    await fsp.writeFile(path.join(destRoot, "stale.txt"), "gone");
    await runSync({
      ...baseOpts({ dryRun: true }),
      prune: true,
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    expect(lastJson(cap.stdout)).toMatchObject({
      deleted: ["stale.txt"],
      uploaded: ["new.txt"],
    });
    // dry run mutates nothing on either side.
    expect(existsSync(path.join(destRoot, "new.txt"))).toBe(false);
    expect(existsSync(path.join(destRoot, "stale.txt"))).toBe(true);
  });

  test("sync rejects a non-object or provider-less --to", async () => {
    await expect(runSync({ ...baseOpts(), to: "null" })).rejects.toThrow(
      FilesError
    );
  });

  test("sync surfaces verbose per-key progress on stderr", async () => {
    await writeObject("p.txt", "data");

    const destRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dst-")
    );

    tmpDirs.push(destRoot);
    cap.stderr.length = 0;
    await runSync({
      ...baseOpts({ verbose: true }),
      to: JSON.stringify({ provider: "fs", root: destRoot }),
    });
    expect(cap.stderr.join("")).toContain("uploaded p.txt");
  });
});

// An s3-fetch source whose every request is refused with a 403, so a bulk
// call reports each key as an Unauthorized error instead of throwing.
const deniedS3 = (): CommonRunOpts["global"] => ({
  accessKeyId: "AKIATEST",
  bucket: "bucket",
  configJson: {
    fetch: () =>
      Promise.resolve(
        new Response(
          "<Error><Code>AccessDenied</Code><Message>denied</Message></Error>",
          { status: 403 }
        )
      ),
  },
  endpoint: "https://s3.test",
  provider: "s3-fetch",
  region: "us-east-1",
  secretAccessKey: "secret",
});

/**
 * `fetch` for a client with `limit` connections, each held until its response
 * body has been read or cancelled.
 */
const limitedFetch = (limit: number) => {
  let free = limit;
  const waiting: (() => void)[] = [];

  const release = (): void => {
    const next = waiting.shift();

    if (next) {
      next();
    } else {
      free += 1;
    }
  };

  return async (): Promise<Response> => {
    if (free === 0) {
      const { promise, resolve } = Promise.withResolvers<null>();
      waiting.push(() => resolve(null));
      await promise;
    } else {
      free -= 1;
    }

    const body = new ReadableStream<Uint8Array>(
      {
        cancel: release,
        pull(controller) {
          controller.enqueue(new TextEncoder().encode("body"));
          controller.close();
          release();
        },
      },
      { highWaterMark: 0 }
    );

    return new Response(body, { headers: { "content-length": "4" } });
  };
};

// A destination fs root holding a regular file at `blocker`, so any key
// under `blocker/` fails to write (mkdir EEXIST → Conflict).
const blockedRoot = async (): Promise<string> => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-blk-"));
  tmpDirs.push(dir);
  await fsp.writeFile(path.join(dir, "blocker"), "not a directory");

  return dir;
};

describe("cli/commands partial failures and remaining paths", () => {
  test("download many takes more keys than the client has connections", async () => {
    // Regression: every body was opened before the first was read, so past the
    // AWS SDK's 50 connections the command ended with no file and no output.
    const outDir = await makeRoot();
    const keys = Array.from({ length: 12 }, (_, i) => `d/${i}.txt`);
    // A second spelling of a file is refused, which has to free its body too.
    const twice = ["d//0.txt", "d//1.txt", "d//2.txt"];

    await runDownload({
      ...baseOpts({
        global: { ...deniedS3(), configJson: { fetch: limitedFetch(3) } },
      }),
      concurrency: 5,
      keys: [keys[0] ?? "", ...keys.slice(1), ...twice],
      outDir,
    });

    const out = lastJson(cap.stdout) as {
      errors: { error: { message: string }; key: string }[];
      results: { key: string }[];
    };

    expect(out.results.map(({ key }) => key)).toEqual(keys);
    expect(out.errors.map(({ key }) => key)).toEqual(twice);
    expect(out.errors[0]?.error.message).toContain("refusing to overwrite");
    expect(await fsp.readdir(path.join(outDir, "d"))).toHaveLength(12);
    expect(takeExitCode()).toBe(2);
  });

  test("upload --dir reports per-file errors and exits with the first error's code", async () => {
    const localDir = await fsp.mkdtemp(
      path.join(os.tmpdir(), "files-sdk-dir-")
    );

    tmpDirs.push(localDir);
    await fsp.mkdir(path.join(localDir, "blocker"), { recursive: true });
    await fsp.writeFile(path.join(localDir, "blocker", "x.txt"), "x");
    await fsp.writeFile(path.join(localDir, "ok.txt"), "ok");
    const dest = await blockedRoot();
    await runUpload({
      ...baseOpts({ global: { provider: "fs", root: dest } }),
      dir: localDir,
    });

    const out = lastJson(cap.stdout) as {
      errors: { key: string }[];
      results: { key: string }[];
    };

    expect(out.results.map((r) => r.key)).toEqual(["ok.txt"]);
    expect(out.errors.map((e) => e.key)).toEqual(["blocker/x.txt"]);
    // Conflict → 4.
    expect(takeExitCode()).toBe(4);
  });

  test("delete (many) reports per-key errors and exits with the first error's code", async () => {
    await runDelete({ ...baseOpts({ global: deniedS3() }), keys: ["a", "b"] });
    const out = lastJson(cap.stdout) as { errors: { key: string }[] };
    expect(out.errors.map((e) => e.key).toSorted()).toEqual(["a", "b"]);
    // Unauthorized → 3.
    expect(takeExitCode()).toBe(3);
  });

  test("transfer reports per-key errors and exits with the first error's code", async () => {
    await writeObject("blocker/t.txt", "one");
    const dest = await blockedRoot();
    await runTransfer({
      ...baseOpts(),
      to: JSON.stringify({ provider: "fs", root: dest }),
    });
    const out = lastJson(cap.stdout) as { errors: { key: string }[] };
    expect(out.errors.map((e) => e.key)).toEqual(["blocker/t.txt"]);
    expect(takeExitCode()).toBe(4);
  });

  test("sync reports per-key errors and exits with the first error's code", async () => {
    await writeObject("blocker/s.txt", "one");
    const dest = await blockedRoot();
    await runSync({
      ...baseOpts(),
      to: JSON.stringify({ provider: "fs", root: dest }),
    });
    const out = lastJson(cap.stdout) as { errors: { key: string }[] };
    expect(out.errors.map((e) => e.key)).toEqual(["blocker/s.txt"]);
    expect(takeExitCode()).toBe(4);
  });

  test("sign-upload prints the signed request for a signing provider", async () => {
    await runSignUpload({
      ...baseOpts({ global: deniedS3() }),
      expiresIn: 60,
      key: "up.bin",
    });

    const out = lastJson(cap.stdout) as {
      key: string;
      method: string;
      url: string;
    };

    expect(out.key).toBe("up.bin");
    expect(out.method).toBe("PUT");
    expect(out.url).toContain("X-Amz-Expires=60");
  });

  test("download --stdout --verbose --pretty pretty-prints the JSON metadata on stderr", async () => {
    await writeObject("pv.txt", "pretty");
    cap.stderr.length = 0;
    await runDownload({
      ...baseOpts({ pretty: true, verbose: true }),
      keys: ["pv.txt"],
      stdout: true,
    });
    expect(cap.stdout.join("")).toContain("pretty");
    expect(cap.stderr.join("")).toContain('  "key": "pv.txt"');
  });
});
