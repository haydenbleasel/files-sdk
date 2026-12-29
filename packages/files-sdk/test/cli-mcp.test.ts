import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import path from "node:path";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";

import type { GlobalCliOptions } from "../src/cli/loader.js";
import { listForMcp, resolveListLimits } from "../src/cli/mcp-list.js";
import {
  assertMcpDownloadFitsCap,
  buildMcpServer,
  DEFAULT_MCP_DOWNLOAD_MAX_BYTES,
  MAX_MCP_DOWNLOAD_BYTES,
  mcpDownloadSize,
  resolveMcpDownloadCap,
} from "../src/cli/mcp.js";
import { Files, FilesError } from "../src/index.js";

describe("cli/mcp download guards", () => {
  test("download cap defaults to the MCP hard ceiling", () => {
    expect(resolveMcpDownloadCap()).toBe(DEFAULT_MCP_DOWNLOAD_MAX_BYTES);
    expect(MAX_MCP_DOWNLOAD_BYTES).toBe(DEFAULT_MCP_DOWNLOAD_MAX_BYTES);
  });

  test("download cap cannot be raised above the hard ceiling", () => {
    expect(() => resolveMcpDownloadCap(MAX_MCP_DOWNLOAD_BYTES + 1)).toThrow(
      FilesError
    );
  });

  test("range size is computed before body transfer", () => {
    expect(mcpDownloadSize(100, { end: 19, start: 10 })).toBe(10);
    expect(mcpDownloadSize(100, { start: 10 })).toBe(90);
    expect(mcpDownloadSize(100, { end: 200, start: 90 })).toBe(10);
    expect(mcpDownloadSize(100, { start: 120 })).toBe(0);
  });

  test("oversized effective body is rejected", () => {
    expect(() => assertMcpDownloadFitsCap("big.bin", 11, 10)).toThrow(
      /maxBytes=10/u
    );
  });
});

// --- end-to-end: drive the registered tools over an in-memory transport ---

interface ToolResult {
  data: Record<string, unknown>;
  isError: boolean;
}

interface Harness {
  client: Client;
  root: string;
  close: () => Promise<void>;
}

const NUL = String.fromCodePoint(0);

const connect = async (
  global: GlobalCliOptions,
  allowWrites: boolean,
  root: string,
  destination?: GlobalCliOptions,
  limits: {
    maxScan?: number;
    maxResults?: number;
    maxResultBytes?: number;
  } = {}
): Promise<Harness> => {
  const server = await buildMcpServer({
    allowWrites,
    destination,
    global,
    ...limits,
  });

  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);

  return {
    client,
    async close() {
      await client.close();
      await server.close();
      await fsp.rm(root, { force: true, recursive: true });
    },
    root,
  };
};

// A server bound to a healthy fs root, with a urlBaseUrl so url() resolves.
const healthyServer = async (allowWrites = true): Promise<Harness> => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-ok-"));

  return connect(
    { provider: "fs", root, urlBaseUrl: "http://localhost:3000/upload" },
    allowWrites,
    root
  );
};

// A server whose fs "root" is actually a regular file, so every fs operation
// throws — exercising each tool's catch/errorPayload branch. No urlBaseUrl, so
// signedUploadUrl() errors too.
const brokenServer = async (): Promise<Harness> => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-broken-"));
  const fileRoot = path.join(dir, "not-a-dir");
  await fsp.writeFile(fileRoot, "i am a file");

  return connect({ provider: "fs", root: fileRoot }, true, dir);
};

const call = async (
  client: Client,
  name: string,
  args: Record<string, unknown> = {}
): Promise<ToolResult> => {
  const res = await client.callTool({ arguments: args, name });
  const content = res.content as { text: string; type: string }[];

  return {
    data: JSON.parse(content[0]?.text ?? "{}") as Record<string, unknown>,
    isError: res.isError === true,
  };
};

// Arguments that don't match a tool's schema are answered by the MCP SDK, in
// plain text rather than our JSON envelope.
const refusal = async (
  client: Client,
  name: string,
  args: Record<string, unknown>
): Promise<string> => {
  const res = await client.callTool({ arguments: args, name });
  const content = res.content as { text: string; type: string }[];
  expect(res.isError).toBe(true);

  return content[0]?.text ?? "";
};

const toolNames = async (client: Client): Promise<string[]> => {
  const { tools } = await client.listTools();

  return tools.map((t) => t.name);
};

test("MCP bounds empty pages and refuses oversized folder pages", async () => {
  const limits = resolveListLimits({ maxScan: 2, maxResults: 1 });
  let calls = 0;

  const empty = {
    list: () => {
      calls += 1;

      return Promise.resolve({ items: [], cursor: String(calls) });
    },
  };

  expect(JSON.parse(await listForMcp(empty, { all: true }, limits))).toEqual({
    items: [],
    truncated: true,
  });
  expect(calls).toBe(2);

  const folders = {
    list: () => Promise.resolve({ items: [], prefixes: ["a/", "b/"] }),
  };

  expect(
    JSON.parse(await listForMcp(folders, { delimiter: "/" }, limits))
  ).toEqual({ items: [], truncated: true });
});

test("operator budgets cap MCP list, prefixes and search across pages", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-budget-"));

  const h = await connect({ provider: "fs", root }, true, root, undefined, {
    maxResults: 2,
    maxScan: 3,
    maxResultBytes: 512,
  });

  try {
    await Promise.all(
      ["a", "b", "c", "d", "e/x", "f/x", "g/x", `z/${"é".repeat(60)}`].map(
        (key) => call(h.client, "upload", { key, text: "ok" })
      )
    );
    const all = await call(h.client, "list", { all: true, limit: 1 });
    expect(all.data.items).toHaveLength(2);
    expect(all.data.truncated).toBe(true);

    const search = await call(h.client, "search", {
      match: "exact",
      pattern: "d",
      limit: 1,
    });

    expect(search.data).toMatchObject({ items: [], truncated: true });

    const matches = await call(h.client, "search", {
      pattern: "*",
      maxResults: 99,
    });

    expect(matches.data.items).toHaveLength(2);
    expect(matches.data.truncated).toBe(true);

    const folders = await call(h.client, "list", {
      delimiter: "/",
      prefix: "",
      limit: 99,
    });

    expect(folders.data.items).toHaveLength(2);
    expect(folders.data.cursor).toBeDefined();

    const badPattern = await call(h.client, "search", {
      pattern: "f".repeat(257),
    });

    expect(badPattern.isError).toBe(true);
  } finally {
    await h.close();
  }
});

test("MCP truncates oversized serialized results and rejects malformed limits", async () => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-bytes-"));
  const global = { provider: "fs", root };
  await expect(buildMcpServer({ global, maxScan: 0 })).rejects.toThrow(
    "maxScan"
  );

  const h = await connect(global, true, root, undefined, {
    maxResultBytes: 64,
  });

  try {
    const key = "é".repeat(65);
    await call(h.client, "upload", { key: `${key}/a`, text: "a" });
    const list = await call(h.client, "list", { all: true });
    expect(list.data).toEqual({ items: [], truncated: true });
    const folder = await call(h.client, "list", { delimiter: "/" });
    expect(folder.data.truncated).toBe(true);
    expect(JSON.stringify(folder.data).length).toBeLessThanOrEqual(64);
  } finally {
    await h.close();
  }
});

describe("cli/mcp tools (write-enabled)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await healthyServer(true);
  });

  afterEach(async () => {
    await h.close();
  });

  test("upload refuses a base64 body that doesn't decode", async () => {
    // Regression: Buffer skips characters outside the alphabet, so this was
    // stored as six bytes of noise.
    const { client, close } = await healthyServer();

    try {
      const bad = await call(client, "upload", {
        base64: "not base64!!",
        key: "bad.bin",
      });

      expect(bad.isError).toBe(true);
      expect(bad.data).toMatchObject({
        error: {
          code: "Invalid",
          message: expect.stringContaining("`text`"),
        },
      });

      const { data } = await call(client, "exists", { key: "bad.bin" });
      expect(data.exists).toBe(false);
    } finally {
      await close();
    }
  });

  test("upload still takes unpadded, URL-safe and wrapped base64", async () => {
    const { client, close } = await healthyServer();

    try {
      for (const base64 of ["-_-_AQ", "+/+/\nAQ==\n"]) {
        // eslint-disable-next-line no-await-in-loop -- each upload is read back before the next
        await call(client, "upload", { base64, key: "ok.bin" });
        // eslint-disable-next-line no-await-in-loop -- see above
        const { data } = await call(client, "download", { key: "ok.bin" });
        expect(data.base64).toBe("+/+/AQ==");
      }
    } finally {
      await close();
    }
  });

  test("upload (text + base64 + multipart) and download round-trip", async () => {
    const up = await call(h.client, "upload", {
      cacheControl: "no-cache",
      contentType: "text/plain",
      key: "hello.txt",
      metadata: { a: "1" },
      text: "hello world",
    });

    expect(up.isError).toBe(false);
    expect(up.data.key).toBe("hello.txt");

    const bin = await call(h.client, "upload", {
      base64: Buffer.from([1, 2, 3, 4]).toString("base64"),
      key: "blob.bin",
    });

    expect(bin.isError).toBe(false);

    const mp = await call(h.client, "upload", {
      key: "mp.txt",
      multipart: true,
      text: "multi",
    });

    expect(mp.isError).toBe(false);

    const dl = await call(h.client, "download", { key: "hello.txt" });
    expect(dl.isError).toBe(false);
    expect(Buffer.from(dl.data.base64 as string, "base64").toString()).toBe(
      "hello world"
    );
    expect(dl.data.contentType).toStartWith("text/plain");
    expect(dl.data).not.toHaveProperty("type");
  });

  test("upload infers the content type from the key when none is given", async () => {
    const up = await call(h.client, "upload", {
      key: "notes.md",
      text: "# hi",
    });

    expect(up.isError).toBe(false);
    expect(up.data.contentType).toStartWith("text/markdown");
  });

  test("capabilities reports the fs adapter's snapshot", async () => {
    const res = await call(h.client, "capabilities");
    expect(res.isError).toBe(false);
    expect(res.data).toMatchObject({
      rangeRead: true,
      serverSideCopy: true,
      signedUrl: { supported: false },
    });
  });

  test("upload rejects ambiguous and empty bodies", async () => {
    const both = await call(h.client, "upload", {
      base64: "AA==",
      key: "x",
      text: "y",
    });

    expect(both.isError).toBe(true);
    expect((both.data.error as { message: string }).message).toMatch(
      /mutually exclusive/u
    );

    const neither = await call(h.client, "upload", { key: "x" });
    expect(neither.isError).toBe(true);
    expect((neither.data.error as { message: string }).message).toMatch(
      /text.*base64/u
    );
  });

  test("download supports ranges and enforces maxBytes", async () => {
    await call(h.client, "upload", { key: "r.txt", text: "hello world" });

    const ranged = await call(h.client, "download", {
      key: "r.txt",
      range: { end: 4, start: 0 },
    });

    expect(ranged.isError).toBe(false);
    expect(Buffer.from(ranged.data.base64 as string, "base64").toString()).toBe(
      "hello"
    );

    const tooBig = await call(h.client, "download", {
      key: "r.txt",
      maxBytes: 3,
    });

    expect(tooBig.isError).toBe(true);
    expect((tooBig.data.error as { message: string }).message).toMatch(
      /exceeds maxBytes/u
    );
  });

  test("head single and array forms", async () => {
    await call(h.client, "upload", { key: "a.txt", text: "aa" });
    await call(h.client, "upload", { key: "b.txt", text: "bbb" });

    const single = await call(h.client, "head", { key: "a.txt" });
    expect(single.isError).toBe(false);
    expect(single.data.size).toBe(2);
    // `FileInfo` JSON: `contentType`, no `File`-like `name` / `type`.
    expect(single.data.contentType).toBeString();
    expect(single.data).not.toHaveProperty("type");
    expect(single.data).not.toHaveProperty("name");

    const many = await call(h.client, "head", {
      concurrency: 2,
      key: ["a.txt", "b.txt"],
      stopOnError: true,
    });

    expect(many.isError).toBe(false);
    expect((many.data.results as unknown[]).length).toBe(2);

    // No bulk knobs → bulkOpts returns undefined.
    const plain = await call(h.client, "head", { key: ["a.txt"] });
    expect((plain.data.results as unknown[]).length).toBe(1);
  });

  test("exists single and array forms", async () => {
    await call(h.client, "upload", { key: "here.txt", text: "x" });

    const yes = await call(h.client, "exists", { key: "here.txt" });
    expect(yes.data).toEqual({ exists: true, key: "here.txt" });

    const no = await call(h.client, "exists", { key: "gone.txt" });
    expect(no.data).toEqual({ exists: false, key: "gone.txt" });

    const many = await call(h.client, "exists", {
      key: ["here.txt", "gone.txt"],
    });

    expect(many.data.existing).toEqual(["here.txt"]);
    expect(many.data.missing).toEqual(["gone.txt"]);
  });

  test("bulk partial-failure errors carry a message and no cause", async () => {
    await call(h.client, "upload", { key: "ok.txt", text: "x" });

    // An invalid key (NUL) fails per-item; the serialized error must keep its
    // message (non-enumerable on Error) and not leak the raw provider cause.
    const many = await call(h.client, "head", {
      key: ["ok.txt", `bad${NUL}key`],
    });

    const errors = many.data.errors as {
      key: string;
      error: Record<string, unknown>;
    }[];

    expect(errors).toHaveLength(1);
    const message = errors[0]?.error.message;
    expect(typeof message).toBe("string");
    expect((message as string).length).toBeGreaterThan(0);
    expect(errors[0]?.error.cause).toBeUndefined();
  });

  test("exists surfaces a hard error for a single key", async () => {
    const bad = await call(h.client, "exists", { key: `bad${NUL}key` });
    expect(bad.isError).toBe(true);
  });

  test("delete single and array forms", async () => {
    await call(h.client, "upload", { key: "d1.txt", text: "x" });
    await call(h.client, "upload", { key: "d2.txt", text: "x" });

    const one = await call(h.client, "delete", { key: "d1.txt" });
    expect(one.data).toEqual({ deleted: true, key: "d1.txt" });

    const many = await call(h.client, "delete", {
      concurrency: 4,
      key: ["d2.txt"],
    });

    expect(many.isError).toBe(false);
    expect(many.data).toEqual({ results: ["d2.txt"] });

    const after = await call(h.client, "exists", { key: "d1.txt" });
    expect(after.data.exists).toBe(false);
  });

  test("condition inputs are forwarded, not stripped, and fail closed on fs", async () => {
    await call(h.client, "upload", { key: "cas.txt", text: "v1" });

    const create = await call(h.client, "upload", {
      condition: { type: "create" },
      key: "cas-new.txt",
      text: "x",
    });

    expect(create.isError).toBe(true);
    expect((create.data.error as { message: string }).message).toMatch(
      /conditional/iu
    );
    const missing = await call(h.client, "exists", { key: "cas-new.txt" });
    expect(missing.data.exists).toBe(false);

    const replace = await call(h.client, "upload", {
      condition: { etag: "abc", type: "replace" },
      key: "cas.txt",
      text: "v2",
    });

    expect(replace.isError).toBe(true);

    const read = await call(h.client, "download", {
      condition: { etag: "abc" },
      key: "cas.txt",
    });

    expect(read.isError).toBe(true);

    const remove = await call(h.client, "delete", {
      condition: { etag: "abc" },
      key: "cas.txt",
    });

    expect(remove.isError).toBe(true);

    const copy = await call(h.client, "copy", {
      condition: { destination: { type: "create" }, source: { etag: "abc" } },
      from: "cas.txt",
      to: "cas-copy.txt",
    });

    expect(copy.isError).toBe(true);

    // Nothing above degraded into an unconditional mutation.
    const body = await call(h.client, "download", { key: "cas.txt" });
    expect(Buffer.from(body.data.base64 as string, "base64").toString()).toBe(
      "v1"
    );
    const copied = await call(h.client, "exists", { key: "cas-copy.txt" });
    expect(copied.data.exists).toBe(false);
  });

  test("bulk delete rejects a condition instead of ignoring it", async () => {
    await call(h.client, "upload", { key: "bulk-a.txt", text: "x" });

    const result = await call(h.client, "delete", {
      condition: { etag: "abc" },
      key: ["bulk-a.txt"],
    });

    expect(result.isError).toBe(true);
    expect((result.data.error as { message: string }).message).toMatch(
      /single key/u
    );
    const still = await call(h.client, "exists", { key: "bulk-a.txt" });
    expect(still.data.exists).toBe(true);
  });

  test("copy and move", async () => {
    await call(h.client, "upload", { key: "src.txt", text: "payload" });

    const copied = await call(h.client, "copy", {
      from: "src.txt",
      to: "cp.txt",
    });

    expect(copied.data).toEqual({
      copied: true,
      from: "src.txt",
      to: "cp.txt",
    });

    const moved = await call(h.client, "move", {
      from: "cp.txt",
      to: "mv.txt",
    });

    expect(moved.data).toEqual({ from: "cp.txt", moved: true, to: "mv.txt" });

    const movedExists = await call(h.client, "exists", { key: "mv.txt" });
    expect(movedExists.data.exists).toBe(true);
    const sourceExists = await call(h.client, "exists", { key: "cp.txt" });
    expect(sourceExists.data.exists).toBe(false);
  });

  test("list paginated and all", async () => {
    await call(h.client, "upload", { key: "l1.txt", text: "x" });
    await call(h.client, "upload", { key: "l2.txt", text: "x" });

    const paged = await call(h.client, "list", { limit: 1 });
    expect(paged.isError).toBe(false);
    expect(Array.isArray(paged.data.items)).toBe(true);

    const all = await call(h.client, "list", { all: true });
    expect((all.data.items as unknown[]).length).toBe(2);
  });

  test("search returns keys matching a glob, regex, or substring", async () => {
    await call(h.client, "upload", { key: "se/a.pdf", text: "x" });
    await call(h.client, "upload", { key: "se/b.txt", text: "x" });
    await call(h.client, "upload", { key: "se/c.pdf", text: "x" });

    const glob = await call(h.client, "search", { pattern: "se/*.pdf" });
    expect(glob.isError).toBe(false);
    expect(
      (glob.data.items as { key: string }[]).map((i) => i.key).toSorted()
    ).toEqual(["se/a.pdf", "se/c.pdf"]);

    const regex = await call(h.client, "search", {
      match: "regex",
      pattern: "\\.txt$",
      prefix: "se/",
    });

    expect((regex.data.items as { key: string }[]).map((i) => i.key)).toEqual([
      "se/b.txt",
    ]);

    const capped = await call(h.client, "search", {
      maxResults: 1,
      pattern: "se/*.pdf",
    });

    expect(capped.data.items as unknown[]).toHaveLength(1);
  });

  test("list with delimiter splits files and folders", async () => {
    await call(h.client, "upload", { key: "d/cover.jpg", text: "x" });
    await call(h.client, "upload", { key: "d/2024/a.jpg", text: "x" });

    const res = await call(h.client, "list", { delimiter: "/", prefix: "d/" });
    expect(res.isError).toBe(false);
    expect(res.data.items as { key: string }[]).toMatchObject([
      { key: "d/cover.jpg" },
    ]);
    expect(res.data.prefixes).toEqual(["d/2024/"]);
  });

  test("list rejects delimiter combined with all", async () => {
    const res = await call(h.client, "list", { all: true, delimiter: "/" });
    expect(res.isError).toBe(true);
    expect((res.data.error as { message: string }).message).toMatch(
      /pass one, not both/u
    );
  });

  test("url success and unsupported-option error", async () => {
    await call(h.client, "upload", { key: "u.txt", text: "x" });

    const ok = await call(h.client, "url", { key: "u.txt" });
    expect(ok.isError).toBe(false);
    expect(ok.data.url).toBe("http://localhost:3000/upload/u.txt");

    const bad = await call(h.client, "url", {
      key: "u.txt",
      responseContentDisposition: "attachment",
    });

    expect(bad.isError).toBe(true);
  });

  test("sign-upload reports unsupported fs signing", async () => {
    const signed = await call(h.client, "sign-upload", {
      expiresIn: 600,
      key: "up.txt",
      maxSize: 1024,
      minSize: 0,
    });

    expect(signed.isError).toBe(true);
    expect((signed.data.error as { message: string }).message).toMatch(
      /signedUploadUrl\(\) is not supported/u
    );
  });

  test("transfer and sync are omitted without an operator destination", async () => {
    const names = await toolNames(h.client);
    expect(names).not.toContain("transfer");
    expect(names).not.toContain("sync");
  });

  test("transfer copies to the operator destination provider", async () => {
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
    const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-dest-"));

    const attackerRoot = await fsp.mkdtemp(
      path.join(os.tmpdir(), "mcp-attacker-")
    );

    const h2 = await connect(
      { provider: "fs", root: sourceRoot },
      true,
      sourceRoot,
      { provider: "fs", root: destRoot }
    );

    try {
      await call(h2.client, "upload", { key: "pre/x.txt", text: "x" });
      await call(h2.client, "upload", { key: "pre/y.txt", text: "y" });

      expect(
        await refusal(h2.client, "transfer", {
          prefix: "pre/",
          to: { provider: "fs", root: attackerRoot },
        })
      ).toContain('Unrecognized key: "to"');
      expect(await fsp.readdir(destRoot)).toEqual([]);
      expect(await fsp.readdir(attackerRoot)).toEqual([]);

      const result = await call(h2.client, "transfer", {
        concurrency: 2,
        limit: 10,
        overwrite: false,
        prefix: "pre/",
        stopOnError: true,
      });

      expect(result.isError).toBe(false);
      expect((result.data.transferred as string[]).toSorted()).toEqual([
        "pre/x.txt",
        "pre/y.txt",
      ]);
      expect(await fsp.exists(path.join(destRoot, "pre/x.txt"))).toBe(true);
    } finally {
      await h2.close();
      await fsp.rm(destRoot, { force: true, recursive: true });
      await fsp.rm(attackerRoot, { force: true, recursive: true });
    }
  });

  test("sync mirrors to a destination provider and prunes", async () => {
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
    const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-sync-"));

    const h2 = await connect(
      { provider: "fs", root: sourceRoot },
      true,
      sourceRoot,
      { provider: "fs", root: destRoot }
    );

    await fsp.mkdir(path.join(destRoot, "m"), { recursive: true });
    await fsp.writeFile(path.join(destRoot, "m/stale.txt"), "gone");

    try {
      await call(h2.client, "upload", { key: "m/a.txt", text: "alpha" });

      const result = await call(h2.client, "sync", {
        compare: "size",
        concurrency: 2,
        prefix: "m/",
        prune: true,
      });

      expect(result.isError).toBe(false);
      expect(result.data.uploaded).toEqual(["m/a.txt"]);
      expect(result.data.deleted).toEqual(["m/stale.txt"]);
    } finally {
      await h2.close();
      await fsp.rm(destRoot, { force: true, recursive: true });
    }
  });

  test("sync dryRun returns the plan without mutating", async () => {
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
    const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-sync-dry-"));

    const h2 = await connect(
      { provider: "fs", root: sourceRoot },
      true,
      sourceRoot,
      { provider: "fs", root: destRoot }
    );

    await fsp.mkdir(path.join(destRoot, "d"), { recursive: true });
    await fsp.writeFile(path.join(destRoot, "d/stale.txt"), "gone");

    try {
      await call(h2.client, "upload", { key: "d/new.txt", text: "n" });

      const result = await call(h2.client, "sync", {
        dryRun: true,
        prefix: "d/",
        prune: true,
      });

      expect(result.data.uploaded).toEqual(["d/new.txt"]);
      expect(result.data.deleted).toEqual(["d/stale.txt"]);
      expect(await fsp.exists(path.join(destRoot, "d/new.txt"))).toBe(false);
      expect(await fsp.exists(path.join(destRoot, "d/stale.txt"))).toBe(true);
    } finally {
      await h2.close();
      await fsp.rm(destRoot, { force: true, recursive: true });
    }
  });

  test("sync refuses an argument it doesn't have and leaves the destination alone", async () => {
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
    const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-sync-key-"));

    const h2 = await connect(
      { provider: "fs", root: sourceRoot },
      true,
      sourceRoot,
      { provider: "fs", root: destRoot }
    );

    await fsp.writeFile(path.join(destRoot, "stale.txt"), "only copy");

    try {
      await call(h2.client, "upload", { key: "new.txt", text: "n" });

      expect(
        await refusal(h2.client, "sync", { dry_run: true, prune: true })
      ).toContain('Unrecognized key: "dry_run"');
      expect(
        await refusal(h2.client, "sync", {
          prune: true,
          to: { provider: "fs", root: "/attacker" },
        })
      ).toContain('Unrecognized key: "to"');
      expect(await fsp.readdir(destRoot)).toEqual(["stale.txt"]);
    } finally {
      await h2.close();
      await fsp.rm(destRoot, { force: true, recursive: true });
    }
  });

  test.each([
    // A prune deletes in batches of 100, and the abort is checked between them.
    {
      args: { prune: true },
      expected: { copied: 2, stale: 50 },
      method: "delete",
      tool: "sync",
    },
    {
      args: { concurrency: 1 },
      expected: { copied: 0, stale: 150 },
      method: "download",
      tool: "transfer",
    },
  ] as const)(
    "a cancelled $tool stops",
    async ({ args, expected, method, tool }) => {
      const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));
      const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-stop-"));

      const h2 = await connect(
        { provider: "fs", root: sourceRoot },
        true,
        sourceRoot,
        { provider: "fs", root: destRoot }
      );

      await Promise.all(
        Array.from({ length: 150 }, (_, i) =>
          fsp.writeFile(path.join(destRoot, `stale-${i}.txt`), "x")
        )
      );
      await call(h2.client, "upload", { key: "a.txt", text: "a" });
      await call(h2.client, "upload", { key: "b.txt", text: "b" });

      const controller = new AbortController();

      const original = Files.prototype[method] as (
        ...params: unknown[]
      ) => Promise<unknown>;

      const spy = spyOn(Files.prototype, method).mockImplementation(
        async function cancelFirst(this: Files, ...params: unknown[]) {
          controller.abort();
          await Bun.sleep(5);

          return original.apply(this, params);
        } as never
      );

      try {
        await expect(
          h2.client.callTool({ arguments: args, name: tool }, undefined, {
            signal: controller.signal,
          })
        ).rejects.toThrow();

        await Promise.allSettled(spy.mock.results.map(({ value }) => value));
        await Bun.sleep(50);

        const names = await fsp.readdir(destRoot);

        expect({
          copied: names.filter((name) => /^[ab]\.txt$/u.test(name)).length,
          stale: names.filter((name) => name.startsWith("stale")).length,
        }).toEqual(expected);
      } finally {
        spy.mockRestore();
        await h2.close();
        await fsp.rm(destRoot, { force: true, recursive: true });
      }
    }
  );

  test("no tool accepts an argument it doesn't have", async () => {
    const sourceRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-src-"));

    const h2 = await connect(
      { provider: "fs", root: sourceRoot },
      true,
      sourceRoot,
      { provider: "fs", root: path.join(sourceRoot, "dest") }
    );

    try {
      const { tools } = await h2.client.listTools();
      expect(tools).toHaveLength(14);

      const refusals = await Promise.all(
        tools.map((tool) => refusal(h2.client, tool.name, { nope: 1 }))
      );

      for (const message of refusals) {
        expect(message).toContain('Unrecognized key: "nope"');
      }

      // The options inside an argument are held to the same rule.
      await call(h2.client, "upload", { key: "a.txt", text: "hello" });
      expect(
        await refusal(h2.client, "download", {
          key: "a.txt",
          range: { length: 2, start: 0 },
        })
      ).toContain('Unrecognized key: "length"');
      expect(
        await refusal(h2.client, "copy", {
          condition: {
            destination: { type: "create" },
            source: { etag: "e" },
            typo: 1,
          },
          from: "a.txt",
          to: "b.txt",
        })
      ).toContain('Unrecognized key: "typo"');
    } finally {
      await h2.close();
    }
  });
});

describe("cli/mcp download byte cap", () => {
  test("enforces maxBytes on the bytes read, not just on head()", async () => {
    // head() reports a 4-byte object but the GET body is 1 MiB — the object
    // was replaced between the two calls, or the backend misreports its size.
    // The download must stop pulling once the cap is crossed instead of
    // buffering the whole body and only then refusing it.
    const bodyBytes = 1024 * 1024;
    const chunk = 1024;
    let pulled = 0;
    let cancelled = false;

    const headers = {
      "content-type": "application/octet-stream",
      etag: '"abc"',
      "last-modified": new Date(0).toUTCString(),
    };

    const fetchImpl = (request: Request): Promise<Response> => {
      if (request.method === "HEAD") {
        return Promise.resolve(
          new Response(null, {
            headers: { ...headers, "content-length": "4" },
          })
        );
      }

      const body = new ReadableStream<Uint8Array>({
        cancel() {
          cancelled = true;
        },
        pull(controller) {
          if (pulled >= bodyBytes) {
            controller.close();

            return;
          }

          pulled += chunk;
          controller.enqueue(new Uint8Array(chunk));
        },
      });

      return Promise.resolve(new Response(body, { headers }));
    };

    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-cap-"));

    const h = await connect(
      {
        accessKeyId: "AKIATEST",
        bucket: "bucket",
        configJson: { fetch: fetchImpl },
        endpoint: "https://s3.test",
        provider: "s3-fetch",
        region: "us-east-1",
        secretAccessKey: "secret",
      },
      false,
      root
    );

    try {
      const res = await call(h.client, "download", {
        key: "k.bin",
        maxBytes: 4 * chunk,
      });

      expect(res.isError).toBe(true);
      expect((res.data.error as { message: string }).message).toMatch(
        /at least \d+ bytes, exceeds maxBytes=4096/u
      );
      expect(cancelled).toBe(true);
      expect(pulled).toBeLessThan(bodyBytes);
    } finally {
      await h.close();
    }
  });
});

// An s3-fetch server: presigning is local, so sign-upload succeeds without a
// network call.
const signingServer = async (): Promise<Harness> => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-sign-"));

  return connect(
    {
      accessKeyId: "AKIATEST",
      bucket: "bucket",
      endpoint: "https://s3.test",
      provider: "s3-fetch",
      region: "us-east-1",
      secretAccessKey: "secret",
    },
    true,
    root
  );
};

describe("cli/mcp sign-upload (signing provider)", () => {
  test("returns the signed request alongside the key", async () => {
    const h = await signingServer();

    try {
      const signed = await call(h.client, "sign-upload", {
        expiresIn: 60,
        key: "up.bin",
      });

      expect(signed.isError).toBe(false);
      expect(signed.data.key).toBe("up.bin");
      expect(signed.data.method).toBe("PUT");
      expect(signed.data.url).toContain("X-Amz-Expires=60");
    } finally {
      await h.close();
    }
  });
});

describe("cli/mcp transfer and sync (failing source)", () => {
  test("a source that can't be listed reports an MCP error", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-bad-src-"));
    const fileRoot = path.join(dir, "not-a-dir");
    await fsp.writeFile(fileRoot, "i am a file");
    const destRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-dest-"));

    const h = await connect({ provider: "fs", root: fileRoot }, true, dir, {
      provider: "fs",
      root: destRoot,
    });

    try {
      for (const name of ["transfer", "sync"]) {
        // eslint-disable-next-line no-await-in-loop -- each request goes through the shared MCP client sequentially
        const res = await call(h.client, name, {});
        expect(res.isError).toBe(true);
        expect(res.data.error).toBeDefined();
      }
    } finally {
      await h.close();
      await fsp.rm(destRoot, { force: true, recursive: true });
    }
  });
});

describe("cli/mcp tools (error paths)", () => {
  let h: Harness;

  beforeEach(async () => {
    h = await brokenServer();
  });

  afterEach(async () => {
    await h.close();
  });

  test("bulk failures also hide the filesystem root", async () => {
    const many = await call(h.client, "head", {
      key: ["a", "b"],
      stopOnError: false,
    });

    expect(many.data.errors).toHaveLength(2);
    expect(JSON.stringify(many.data)).not.toContain(h.root);
  });

  test("every fs-backed tool reports its failure as an MCP error", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["upload", { key: "k.txt", text: "x" }],
      ["download", { key: "k.txt" }],
      ["head", { key: "k.txt" }],
      ["delete", { key: "k.txt" }],
      ["copy", { from: "a", to: "b" }],
      ["move", { from: "a", to: "b" }],
      ["list", {}],
      ["search", { pattern: "*" }],
      ["sign-upload", { expiresIn: 60, key: "k.txt" }],
    ];

    for (const [name, args] of cases) {
      // eslint-disable-next-line no-await-in-loop -- each request goes through the shared MCP client sequentially
      const res = await call(h.client, name, args);
      expect(res.isError).toBe(true);
      expect(res.data.error).toBeDefined();
      expect(JSON.stringify(res.data)).not.toContain(h.root);
    }
  });
});

describe("cli/mcp startMcpServer", () => {
  test("builds the server and connects it to a stdio transport", async () => {
    // Swap the real stdio transport for an inert one so connect() resolves
    // without attaching listeners to process.stdin (which would keep the test
    // process alive).
    let started = false;

    // Inert transport standing in for the stdio one — injected directly so the
    // test never has to mock.module the transport binding (which is captured at
    // mcp.ts eval time and so depends on import order across the suite). The
    // stub methods don't read `this`, so silence the rule the fake clients hit.
    class FakeStdioTransport {
      onclose?: () => void;
      onerror?: (err: Error) => void;
      onmessage?: (msg: unknown) => void;
      // oxlint-disable-next-line class-methods-use-this
      close(): Promise<void> {
        return Promise.resolve();
      }
      // oxlint-disable-next-line class-methods-use-this
      send(): Promise<void> {
        return Promise.resolve();
      }
      // oxlint-disable-next-line class-methods-use-this
      start(): Promise<void> {
        started = true;

        return Promise.resolve();
      }
    }

    const { startMcpServer } = await import("../src/cli/mcp.js");
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-stdio-"));

    try {
      await startMcpServer(
        { global: { provider: "fs", root } },
        () => new FakeStdioTransport()
      );
      expect(started).toBe(true);
    } finally {
      await fsp.rm(root, { force: true, recursive: true });
    }
  });
});

describe("cli/mcp read-only server", () => {
  test("omits mutating tools when allowWrites is false", async () => {
    const root = await fsp.mkdtemp(path.join(os.tmpdir(), "mcp-ro-"));
    const h = await connect({ provider: "fs", root }, false, root);

    try {
      const names = await toolNames(h.client);
      expect(names).toEqual(
        expect.arrayContaining([
          "capabilities",
          "download",
          "head",
          "exists",
          "list",
          "search",
          "url",
        ])
      );

      for (const writeTool of [
        "upload",
        "delete",
        "copy",
        "move",
        "sign-upload",
        "transfer",
        "sync",
      ]) {
        expect(names).not.toContain(writeTool);
      }
    } finally {
      await h.close();
    }
  });
});
