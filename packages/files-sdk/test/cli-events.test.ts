// `files events parse` — the command and its commander wiring.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";

import { runEventsParse } from "../src/cli/commands.js";
import { buildProgram } from "../src/cli/program.js";

const FIXTURES = path.join(import.meta.dirname, "fixtures", "events");

type WriteFn = typeof process.stdout.write;

let stdout: string[] = [];
let stderr: string[] = [];
let restore: () => void = () => {};

beforeEach(() => {
  stdout = [];
  stderr = [];
  const origOut = process.stdout.write.bind(process.stdout) as WriteFn;
  const origErr = process.stderr.write.bind(process.stderr) as WriteFn;
  const origExitCode = process.exitCode;
  (process.stdout as { write: WriteFn }).write = ((chunk: string) => {
    stdout.push(String(chunk));

    return true;
  }) as WriteFn;
  (process.stderr as { write: WriteFn }).write = ((chunk: string) => {
    stderr.push(String(chunk));

    return true;
  }) as WriteFn;
  restore = () => {
    (process.stdout as { write: WriteFn }).write = origOut;
    (process.stderr as { write: WriteFn }).write = origErr;
    process.exitCode = origExitCode ?? 0;
  };
});

afterEach(() => restore());

const printed = (): {
  key: string;
  type: string;
  source: string;
  provider?: string;
}[] =>
  JSON.parse(stdout.join("").trim()) as {
    key: string;
    type: string;
    source: string;
    provider?: string;
  }[];

describe("files events parse", () => {
  test("--format reads a delivery with no provider configured", async () => {
    await runEventsParse({
      dryRun: false,
      file: path.join(FIXTURES, "s3/sqs-body.json"),
      format: "s3",
      global: {},
      json: true,
      pretty: false,
      verbose: false,
    });
    expect(printed()).toMatchObject([
      { key: "test.pdf", source: "provider", type: "created" },
    ]);
  });

  test("--key-prefix maps keys the way the instance would", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "files-events-"));
    const file = path.join(dir, "delivery.json");
    await fsp.writeFile(
      file,
      JSON.stringify({
        account: "a",
        action: "PutObject",
        bucket: "b",
        object: { key: "tenant/a.txt", size: 1 },
      })
    );
    await runEventsParse({
      dryRun: false,
      file,
      format: "r2",
      global: { prefix: "tenant" },
      json: true,
      pretty: false,
      verbose: false,
    });
    expect(printed().map((e) => e.key)).toEqual(["a.txt"]);
    await fsp.rm(dir, { force: true, recursive: true });
  });

  test("--format needs no provider when FILES_SDK_PROVIDER is empty", async () => {
    const prev = process.env.FILES_SDK_PROVIDER;
    process.env.FILES_SDK_PROVIDER = "";

    try {
      await runEventsParse({
        dryRun: false,
        file: path.join(FIXTURES, "s3/sqs-body.json"),
        format: "s3",
        global: {},
        json: true,
        pretty: false,
        verbose: false,
      });
    } finally {
      if (prev === undefined) {
        delete process.env.FILES_SDK_PROVIDER;
      } else {
        process.env.FILES_SDK_PROVIDER = prev;
      }
    }

    expect(printed()).toHaveLength(1);
  });

  test("without --format, the configured provider picks the format", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "files-events-"));
    // The fs adapter has no notification format to read.
    await expect(
      runEventsParse({
        dryRun: false,
        file: path.join(FIXTURES, "s3/lambda-put.json"),
        global: { provider: "fs", root },
        json: true,
        pretty: false,
        verbose: false,
      })
    ).rejects.toThrow("the fs adapter has no notification format");
    await fsp.rm(root, { force: true, recursive: true });
  });

  test("an S3-compatible provider reads S3 deliveries", async () => {
    await runEventsParse({
      dryRun: false,
      file: path.join(FIXTURES, "s3/minio-webhook-put.json"),
      global: {
        accessKeyId: "k",
        bucket: "test-bucket",
        endpoint: "http://127.0.0.1:9000",
        provider: "minio",
        secretAccessKey: "s",
      },
      json: true,
      pretty: false,
      verbose: false,
    });
    expect(printed()).toMatchObject([{ key: "image.jpg", type: "created" }]);
    expect(stderr.join("")).toBe("");
  });

  test("--format with a provider keeps the provider's adapter", async () => {
    await runEventsParse({
      dryRun: false,
      file: path.join(FIXTURES, "s3/minio-webhook-put.json"),
      format: "s3",
      global: {
        accessKeyId: "k",
        bucket: "test-bucket",
        endpoint: "http://127.0.0.1:9000",
        provider: "minio",
        secretAccessKey: "s",
      },
      json: true,
      pretty: false,
      verbose: false,
    });
    expect(printed()).toMatchObject([
      { key: "image.jpg", provider: "minio", type: "created" },
    ]);
  });

  test("--header supplies delivery headers (appwrite reads the event type there)", async () => {
    const headers = JSON.parse(
      await fsp.readFile(
        path.join(FIXTURES, "appwrite/file-create.headers.json"),
        "utf-8"
      )
    ) as Record<string, string>;

    await runEventsParse({
      dryRun: false,
      file: path.join(FIXTURES, "appwrite/file-create.body"),
      format: "appwrite",
      global: {},
      header: [
        `X-Appwrite-Webhook-Events: ${headers["x-appwrite-webhook-events"]}`,
      ],
      json: true,
      pretty: false,
      verbose: false,
    });
    expect(printed()).toMatchObject([{ type: "created" }]);
  });

  test("a malformed --header is Invalid", async () => {
    // Without a colon, with a name or a value no header can have.
    for (const header of ["no-colon", "bad name: x", "x-name: a\u0000b"]) {
      // eslint-disable-next-line no-await-in-loop -- independent probes, kept in order for a readable failure
      await expect(
        runEventsParse({
          dryRun: false,
          file: path.join(FIXTURES, "appwrite/file-create.body"),
          format: "appwrite",
          global: {},
          header: [header],
          json: true,
          pretty: false,
          verbose: false,
        })
      ).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringContaining("--header"),
      });
    }
  });

  test("with no file and a pipe on stdin, it reads the delivery from stdin", async () => {
    const delivery = await fsp.readFile(
      path.join(FIXTURES, "s3/sqs-body.json"),
      "utf-8"
    );

    const original = process.stdin;
    // A piped stdin isn't a TTY; stand in a readable carrying the delivery.
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: Readable.from([delivery]),
    });

    try {
      await runEventsParse({
        dryRun: false,
        format: "s3",
        global: {},
        json: true,
        pretty: false,
        verbose: false,
      });
    } finally {
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: original,
      });
    }

    expect(printed()).toMatchObject([
      { key: "test.pdf", source: "provider", type: "created" },
    ]);
  });

  test("with no file and a terminal on stdin, it fails instead of waiting", async () => {
    const original = process.stdin.isTTY;
    process.stdin.isTTY = true;

    try {
      await expect(
        runEventsParse({
          dryRun: false,
          format: "s3",
          global: {},
          json: true,
          pretty: false,
          verbose: false,
        })
      ).rejects.toMatchObject({ code: "Invalid" });
    } finally {
      process.stdin.isTTY = original;
    }
  });

  test("is wired into the program", async () => {
    await buildProgram().parseAsync([
      "bun",
      "files",
      "events",
      "parse",
      path.join(FIXTURES, "gcs/pubsub-pull-finalize.json"),
      "--format",
      "gcs",
    ]);
    expect(printed()).toMatchObject([
      { key: "folder/Test.cs", type: "created" },
    ]);
  });
});
