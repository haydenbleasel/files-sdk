import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";

import {
  createDirWriter,
  emit,
  fail,
  fileInfoToJson,
  parseProviderOptions,
  readBody,
  writeBody,
  writeBodyToDir,
} from "../src/cli/io.js";
import { createStoredFile } from "../src/index.js";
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

describe("cli/io emit", () => {
  let cap: Capture;
  beforeEach(() => {
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
  });

  test("json mode (default) writes single-line JSON + newline to stdout", () => {
    emit({ a: 1, b: "x" }, { json: true, pretty: false, verbose: false });
    expect(cap.stdout.join("")).toBe('{"a":1,"b":"x"}\n');
  });

  test("json + pretty indents output", () => {
    emit({ a: 1 }, { json: true, pretty: true, verbose: false });
    expect(cap.stdout.join("")).toBe('{\n  "a": 1\n}\n');
  });

  test("non-json string passes through verbatim", () => {
    emit("hello", { json: false, pretty: false, verbose: false });
    expect(cap.stdout.join("")).toBe("hello\n");
  });

  test("non-json object falls back to pretty JSON for humans", () => {
    emit({ k: 2 }, { json: false, pretty: false, verbose: false });
    expect(cap.stdout.join("")).toBe('{\n  "k": 2\n}\n');
  });

  test("embedded FilesErrors keep their message and drop their cause", () => {
    // Bulk partial-failure results embed live FilesErrors. `message` is a
    // non-enumerable Error property (a bare stringify drops it) and the
    // enumerable `cause` is the raw provider error, which must not leak
    // request internals across the CLI boundary.
    const providerError = Object.assign(new Error("raw provider failure"), {
      requestId: "req-123",
    });

    const payload = {
      errors: [
        {
          error: new FilesError("NotFound", "Not found: b.txt", providerError),
          key: "b.txt",
        },
      ],
      results: ["a.txt"],
    };

    emit(payload, { json: true, pretty: false, verbose: false });

    const parsed = JSON.parse(cap.stdout.join("")) as {
      errors: { key: string; error: Record<string, unknown> }[];
    };

    expect(parsed.errors[0]?.error).toEqual({
      aborted: false,
      code: "NotFound",
      message: "Not found: b.txt",
      timedOut: false,
    });
  });
});

describe("cli/io fail", () => {
  let cap: Capture;
  beforeEach(() => {
    cap = capture();
  });
  afterEach(() => {
    cap.restore();
  });

  const out = { json: true, pretty: false, verbose: false };

  test("NotFound -> exit 1, json error payload on stderr", () => {
    expect(() => fail(new FilesError("NotFound", "nope"), out)).toThrow(
      "__exit:1"
    );
    expect(cap.exits).toEqual([1]);
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload).toEqual({ error: { code: "NotFound", message: "nope" } });
  });

  test("Unauthorized -> exit 3", () => {
    expect(() => fail(new FilesError("Unauthorized", "u"), out)).toThrow(
      "__exit:3"
    );
    expect(cap.exits).toEqual([3]);
  });

  test("Conflict -> exit 4", () => {
    expect(() => fail(new FilesError("Conflict", "c"), out)).toThrow(
      "__exit:4"
    );
    expect(cap.exits).toEqual([4]);
  });

  test("Provider -> exit 5", () => {
    expect(() => fail(new FilesError("Provider", "p"), out)).toThrow(
      "__exit:5"
    );
    expect(cap.exits).toEqual([5]);
  });

  test("Invalid / Unsupported / ReadOnly -> exit 2, like a usage error", () => {
    for (const code of ["Invalid", "Unsupported", "ReadOnly"] as const) {
      expect(() => fail(new FilesError(code, "x"), out)).toThrow("__exit:2");
    }

    expect(cap.exits).toEqual([2, 2, 2]);
  });

  test("plain Error (non-FilesError) reports code=Provider, exits 5", () => {
    expect(() => fail(new Error("boom"), out)).toThrow("__exit:5");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error).toEqual({ code: "Provider", message: "boom" });
  });

  test("a local file error (missing --file) is Invalid, exits 2", () => {
    const enoent = Object.assign(new Error("ENOENT: no such file"), {
      code: "ENOENT",
      path: "/nope/missing.txt",
    });

    expect(() => fail(enoent, out)).toThrow("__exit:2");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.code).toBe("Invalid");
  });

  test("reading a directory as a file (EISDIR, no path) is Invalid, exits 2", async () => {
    // `events parse <dir>`: Node raises EISDIR from the read, after the open,
    // so the error names no path. It is still the command that's wrong.
    const eisdir = await fsp
      .readFile(os.tmpdir(), "utf-8")
      .catch((error: unknown) => error);

    expect(eisdir).toMatchObject({ code: "EISDIR" });
    expect(eisdir).not.toHaveProperty("path");
    expect(() => fail(eisdir, out)).toThrow("__exit:2");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.code).toBe("Invalid");
  });

  test("non-Error thrown value is stringified", () => {
    expect(() => fail("scalar", out)).toThrow("__exit:5");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(payload.error.message).toBe("scalar");
  });

  test("non-json mode writes 'error (CODE): message' to stderr", () => {
    expect(() =>
      fail(new FilesError("NotFound", "missing key"), {
        json: false,
        pretty: false,
        verbose: false,
      })
    ).toThrow("__exit:1");
    expect(cap.stderr.join("")).toBe("error (NotFound): missing key\n");
  });

  test("verbose adds stack in both json and non-json modes", () => {
    const err = new FilesError("Provider", "stacky");
    expect(() =>
      fail(err, { json: true, pretty: false, verbose: true })
    ).toThrow("__exit:5");
    const payload = JSON.parse(cap.stderr.join(""));
    expect(typeof payload.error.stack).toBe("string");
    expect(payload.error.stack.length).toBeGreaterThan(0);

    cap.stderr.length = 0;
    expect(() =>
      fail(err, { json: false, pretty: false, verbose: true })
    ).toThrow("__exit:5");
    const text = cap.stderr.join("");
    expect(text.startsWith("error (Provider): stacky\n")).toBe(true);
    expect(text.includes("FilesError")).toBe(true);
  });
});

/** A body that sends its first bytes, then waits to be finished or broken. */
const makePausedFile = () => {
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();

  return {
    fail: () => writer.abort(new Error("connection lost")),
    file: createStoredFile(
      { contentType: "text/plain", key: "k", size: 100 },
      { factory: () => readable, kind: "stream" }
    ),
    finish: () => writer.close(),
    /** Resolves once the download has read the first bytes. */
    started: writer.write(new TextEncoder().encode("half")),
  };
};

describe("cli/io readBody", () => {
  const tmpDirs: string[] = [];

  const makeTmpFile = async (contents: string): Promise<string> => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-io-"));
    tmpDirs.push(dir);
    const file = path.join(dir, "body.bin");
    await fsp.writeFile(file, contents);

    return file;
  };

  afterEach(async () => {
    await Promise.all(
      tmpDirs.splice(0).map((d) => fsp.rm(d, { force: true, recursive: true }))
    );
  });

  test("from --file: returns a web stream sized from stat()", async () => {
    const file = await makeTmpFile("hello world");
    const { body, hint, size } = await readBody({ file });
    expect(hint).toBe(file);
    expect(size).toBe("hello world".length);
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const chunks: Uint8Array[] = [];

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- sequentially draining a stream reader
      const r = await reader.read();

      if (r.done) {
        break;
      }

      if (r.value) {
        chunks.push(r.value);
      }
    }

    const total = chunks.reduce((acc, c) => acc + c.byteLength, 0);
    const buf = new Uint8Array(total);
    let off = 0;

    for (const c of chunks) {
      buf.set(c, off);
      off += c.byteLength;
    }

    expect(new TextDecoder().decode(buf)).toBe("hello world");
  });

  test("from --stdin: hint=<stdin>, size=-1 (unknown)", async () => {
    // readBody doesn't drain stdin — it just wraps it. Safe to call.
    const { hint, size } = await readBody({ stdin: true });
    expect(hint).toBe("<stdin>");
    expect(size).toBe(-1);
  });

  test("with neither stdin nor file: throws FilesError(Provider)", async () => {
    await expect(readBody({})).rejects.toBeInstanceOf(FilesError);
  });

  test("a directory as --file is Invalid up front, not a mid-upload read error", async () => {
    // Left to the stream, the EISDIR surfaced inside the adapter's upload and
    // took whatever code its error mapper gave it (Conflict on fs, Provider
    // elsewhere) instead of the usage error it is.
    const file = await makeTmpFile("x");

    const error = await readBody({ file: path.dirname(file) }).catch(
      (error_: unknown) => error_
    );

    expect(error).toBeInstanceOf(FilesError);
    expect((error as FilesError).code).toBe("Invalid");
    expect((error as FilesError).message).toMatch(/--file is a directory/u);
  });

  test("an unreadable --file fails up front as a local path error", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      // chmod is a no-op for root on POSIX and isn't meaningful on Windows.
      return;
    }

    const file = await makeTmpFile("secret");
    await fsp.chmod(file, 0o000);

    try {
      // A Node system error naming the path is what `fail()` reports as
      // Invalid (exit 2); from inside the upload it read as Unauthorized or
      // a retryable Provider failure.
      await expect(readBody({ file })).rejects.toMatchObject({
        code: "EACCES",
        path: file,
      });
    } finally {
      await fsp.chmod(file, 0o644);
    }
  });
});

const makeStoredFile = (text: string, key = "k") => {
  const bytes = new TextEncoder().encode(text);

  return createStoredFile(
    {
      contentType: "text/plain",
      etag: '"x"',
      key,
      lastModified: 0,
      size: bytes.byteLength,
    },
    { data: bytes, kind: "buffer" }
  );
};

describe("cli/io writeBody", () => {
  const tmpDirs: string[] = [];

  const makeTmpDir = async (): Promise<string> => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-io-"));
    tmpDirs.push(dir);

    return dir;
  };

  afterEach(async () => {
    await Promise.all(
      tmpDirs.splice(0).map((d) => fsp.rm(d, { force: true, recursive: true }))
    );
  });

  test("--out writes the body to disk", async () => {
    const dir = await makeTmpDir();
    const out = path.join(dir, "got.bin");
    await writeBody(makeStoredFile("payload"), { out });
    expect(await fsp.readFile(out, "utf-8")).toBe("payload");
  });

  test("--stdout pipes the body to process.stdout", async () => {
    // pipe stdout into a buffer by replacing the underlying socket write
    const chunks: string[] = [];
    const origWrite = process.stdout.write.bind(process.stdout) as WriteFn;
    (process.stdout as { write: WriteFn }).write = ((chunk: unknown) => {
      chunks.push(
        typeof chunk === "string"
          ? chunk
          : Buffer.from(chunk as Uint8Array).toString("utf-8")
      );

      return true;
    }) as WriteFn;

    try {
      await writeBody(makeStoredFile("piped"), { stdout: true });
    } finally {
      (process.stdout as { write: WriteFn }).write = origWrite;
    }

    expect(chunks.join("")).toContain("piped");
  });

  test("--out keeps the old file when the download fails half way", async () => {
    // Regression: the file was truncated before the first byte arrived, so a
    // dropped connection replaced a good copy with part of a new one.
    const dir = await makeTmpDir();
    const out = path.join(dir, "got.bin");
    await fsp.writeFile(out, "good copy");
    const { fail: breakBody, file, started } = makePausedFile();

    const writing = writeBody(file, { out });
    await started;
    await breakBody();

    await expect(writing).rejects.toThrow("connection lost");
    expect(await fsp.readFile(out, "utf-8")).toBe("good copy");
    expect(await fsp.readdir(dir)).toEqual(["got.bin"]);
  });

  test("--out leaves nothing behind when a new download fails", async () => {
    const dir = await makeTmpDir();
    const { fail: breakBody, file, started } = makePausedFile();

    const writing = writeBody(file, { out: path.join(dir, "new.bin") });
    await started;
    await breakBody();

    await expect(writing).rejects.toThrow("connection lost");
    expect(await fsp.readdir(dir)).toEqual([]);
  });

  test("--out deletes the partial downloads on Ctrl-C, then lets it end the process", async () => {
    const dir = await makeTmpDir();
    const paused = [makePausedFile(), makePausedFile()];
    const kill = spyOn(process, "kill").mockImplementation(() => true);
    // Not `process.emit()`: packages other test files load listen for SIGINT
    // too, and one of them exits the process.
    const others = new Set(process.listeners("SIGINT"));

    const ours = () =>
      process.listeners("SIGINT").filter((listener) => !others.has(listener));

    try {
      const writing = Promise.allSettled(
        paused.map(({ file }, i) =>
          writeBody(file, { out: path.join(dir, `${i}.bin`) })
        )
      );

      await Promise.all(paused.map(({ started }) => started));
      expect(await fsp.readdir(dir)).toHaveLength(2);

      expect(ours()).toHaveLength(1);
      ours()[0]?.("SIGINT");
      expect(await fsp.readdir(dir)).toEqual([]);
      expect(kill.mock.calls).toEqual([[process.pid, "SIGINT"]]);

      await Promise.all(paused.map(({ fail: breakBody }) => breakBody()));
      await writing;
      expect(ours()).toEqual([]);
    } finally {
      kill.mockRestore();
    }
  });

  test.each(["real.txt", "later.txt"])(
    "--out follows a symlink to %s",
    async (target) => {
      const dir = await makeTmpDir();
      await fsp.writeFile(path.join(dir, "real.txt"), "old");
      const link = path.join(dir, "link");
      await fsp.symlink(target, link);

      await writeBody(makeStoredFile("new"), { out: link });

      expect(await fsp.readlink(link)).toBe(target);
      expect(await fsp.readFile(path.join(dir, target), "utf-8")).toBe("new");
    }
  );

  test("--out writes straight to a device", async () => {
    if (process.platform === "win32") {
      return;
    }

    await writeBody(makeStoredFile("gone"), { out: "/dev/null" });
    const stats = await fsp.stat("/dev/null");
    expect(stats.isCharacterDevice()).toBe(true);
  });

  test("--out keeps an existing file's mode, and refuses a read-only one", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }

    const dir = await makeTmpDir();
    const out = path.join(dir, "got.bin");
    await fsp.writeFile(out, "old");
    await fsp.chmod(out, 0o666);
    await writeBody(makeStoredFile("new"), { out });
    expect(await fsp.readFile(out, "utf-8")).toBe("new");
    const stats = await fsp.stat(out);
    expect(stats.mode % 0o1000).toBe(0o666);

    await fsp.chmod(out, 0o444);
    await expect(
      writeBody(makeStoredFile("newer"), { out })
    ).rejects.toMatchObject({ code: "EACCES", path: out });
    expect(await fsp.readFile(out, "utf-8")).toBe("new");
    expect(await fsp.readdir(dir)).toEqual(["got.bin"]);
  });

  test("--out still writes a file whose folder takes no new ones", async () => {
    if (process.platform === "win32" || process.getuid?.() === 0) {
      return;
    }

    const dir = await makeTmpDir();
    const out = path.join(dir, "got.bin");
    await fsp.writeFile(out, "old");
    await fsp.chmod(dir, 0o555);

    try {
      await writeBody(makeStoredFile("new"), { out });
      expect(await fsp.readFile(out, "utf-8")).toBe("new");
    } finally {
      await fsp.chmod(dir, 0o755);
    }
  });

  test("--out cleans up when the finished download can't be moved into place", async () => {
    const dir = await makeTmpDir();
    const out = path.join(dir, "got.bin");
    const { file, finish, started } = makePausedFile();

    const writing = writeBody(file, { out });
    await started;
    await fsp.mkdir(out);
    await finish();

    await expect(writing).rejects.toBeInstanceOf(Error);
    expect(await fsp.readdir(dir)).toEqual(["got.bin"]);
  });

  test("with neither out nor stdout: throws FilesError", async () => {
    await expect(writeBody(makeStoredFile("x"), {})).rejects.toBeInstanceOf(
      FilesError
    );
  });
});

describe("cli/io writeBodyToDir", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-dir-"));
  });

  afterEach(async () => {
    await fsp.rm(dir, { force: true, recursive: true });
  });

  test("a folder marker becomes a directory", async () => {
    // Regression: `photos/` was written as a file named `photos`, and then
    // `photos/a.jpg` had nowhere to go.
    const marker = await writeBodyToDir(makeStoredFile("", "photos/"), dir);
    await writeBodyToDir(makeStoredFile("jpg", "photos/a.jpg"), dir);
    await writeBodyToDir(makeStoredFile("", "photos/"), dir);

    expect(marker).toBe(path.join(dir, "photos"));
    expect(await fsp.readFile(path.join(dir, "photos/a.jpg"), "utf-8")).toBe(
      "jpg"
    );
  });

  test("a key ending in / with a body is refused, not dropped", async () => {
    await expect(
      writeBodyToDir(makeStoredFile("bytes", "photos/"), dir)
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(await fsp.readdir(dir)).toEqual([]);
  });
});

const loadStored = (text: string, key: string) => () =>
  Promise.resolve(makeStoredFile(text, key));

describe("cli/io createDirWriter", () => {
  let dir: string;

  beforeEach(async () => {
    dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-sdk-cli-dir-"));
  });

  afterEach(async () => {
    await fsp.rm(dir, { force: true, recursive: true });
  });

  const writeAll = (...files: [key: string, body: string][]) => {
    const write = createDirWriter(dir);

    return Promise.allSettled(
      files.map(([key, body]) => write(key, loadStored(body, key)))
    );
  };

  test("a second key for the same file is refused, not written over the first", async () => {
    // Regression: both were reported as downloaded and only the last was there.
    const outcomes = await writeAll(
      ["a/b.txt", "first"],
      ["a//b.txt", "second"],
      ["./a/b.txt", "third"]
    );

    expect(outcomes.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
      "rejected",
    ]);
    expect(outcomes[1]).toMatchObject({
      reason: {
        code: "Invalid",
        message: expect.stringContaining('"a//b.txt" and "a/b.txt"'),
      },
    });
    expect(await fsp.readFile(path.join(dir, "a/b.txt"), "utf-8")).toBe(
      "first"
    );
  });

  test("keys that differ in case are refused only where the disk ignores case", async () => {
    await fsp.writeFile(path.join(dir, "PROBE"), "");
    const ignoresCase = existsSync(path.join(dir, "probe"));

    const outcomes = await writeAll(
      ["Report.txt", "upper"],
      ["report.txt", "lower"]
    );

    expect(outcomes.map(({ status }) => status)).toEqual([
      "fulfilled",
      ignoresCase ? "rejected" : "fulfilled",
    ]);
    expect(await fsp.readFile(path.join(dir, "Report.txt"), "utf-8")).toBe(
      "upper"
    );
  });

  test("the same key twice, and folders that share a directory, are fine", async () => {
    const outcomes = await writeAll(
      ["a.txt", "same"],
      ["a.txt", "same"],
      ["photos/", ""],
      ["photos//", ""]
    );

    expect(outcomes.map(({ status }) => status)).toEqual([
      "fulfilled",
      "fulfilled",
      "fulfilled",
      "fulfilled",
    ]);
  });

  test("a key whose first claimant failed is written", async () => {
    const write = createDirWriter(dir);
    const { fail: breakBody, file, started } = makePausedFile();
    const first = write("k", () => Promise.resolve(file));

    const second = write("./k", loadStored("second", "./k"));

    await started;
    await breakBody();

    await expect(first).rejects.toThrow("connection lost");
    expect(await second).toEqual({ key: "./k", path: path.join(dir, "k") });
    expect(await fsp.readFile(path.join(dir, "k"), "utf-8")).toBe("second");
  });
});

describe("cli/io fileInfoToJson", () => {
  test("projects only the FileInfo fields, even off a downloaded file", () => {
    const file = createStoredFile(
      {
        contentType: "text/plain",
        etag: '"abc"',
        key: "k/x",
        lastModified: 123,
        metadata: { a: "1" },
        size: 9,
      },
      { data: new Uint8Array(9), kind: "buffer" }
    );

    const json = fileInfoToJson(file);
    expect(json).toEqual({
      contentType: "text/plain",
      etag: '"abc"',
      key: "k/x",
      lastModified: 123,
      metadata: { a: "1" },
      size: 9,
    });
    // The download-only `File`-like aliases and body accessors stay out.
    expect(Object.keys(json).toSorted()).toEqual([
      "contentType",
      "etag",
      "key",
      "lastModified",
      "metadata",
      "size",
    ]);
  });
});

describe("cli/io parseProviderOptions", () => {
  test("an empty flag value is rejected, naming the flag", () => {
    expect(() => parseProviderOptions("", "--to")).toThrow(
      /--to must be a JSON object/u
    );
  });

  test("a JSON object decodes to provider options", () => {
    expect(parseProviderOptions('{"provider":"fs"}', "--to")).toEqual({
      provider: "fs",
    });
  });

  test("keyPrefix (the --key-prefix flag's name) is an alias for prefix", () => {
    for (const json of [
      '{"provider":"fs","prefix":"backup"}',
      '{"provider":"fs","keyPrefix":"backup"}',
      '{"provider":"fs","keyPrefix":"backup","prefix":"backup"}',
    ]) {
      expect(parseProviderOptions(json, "--to")).toEqual({
        prefix: "backup",
        provider: "fs",
      });
    }
  });

  test("a keyPrefix that contradicts prefix is Invalid", () => {
    expect(() =>
      parseProviderOptions('{"keyPrefix":"a","prefix":"b"}', "--to")
    ).toThrow(/--to: "prefix" and "keyPrefix".*different/u);
  });

  test("unknown keys are Invalid and named, prototype names included", () => {
    let caught: unknown;

    try {
      parseProviderOptions(
        '{"provider":"fs","bukcet":"b","toString":"x"}',
        "--to"
      );
    } catch (error) {
      caught = error;
    }

    expect(caught).toMatchObject({ code: "Invalid" });
    expect((caught as Error).message).toContain('"bukcet", "toString"');
    expect((caught as Error).message).toContain("configJson");
  });
});
