import { describe, expect, test } from "bun:test";

import { ToolLoopAgent, generateText, streamText } from "ai";
import type { LanguageModel, ToolSet } from "ai";
import { MockLanguageModelV4 } from "ai/test";

import { createFileTools } from "../src/ai-sdk/index.js";
import { Files, FilesError } from "../src/index.js";
import type { DownloadOptions } from "../src/index.js";
import { MAX_DOWNLOAD_BYTES } from "../src/internal/ai-tools/schemas.js";
import { fakeAdapter } from "./fake-adapter.js";

// `Tool<INPUT, OUTPUT>` is invariant in INPUT (INPUT appears in
// `needsApproval`'s function position), so a single nominal alias can't
// accept the differently-shaped tools returned by `createFileTools`. The
// tests only poke at `execute` / `needsApproval` / etc., so we view each
// tool through this minimal structural shape.
// Minimal structural stand-in for `ai`'s `ToolExecutionOptions`. The file tools'
// executors only read `toolCallId`/`messages`, and importing the real type
// couples this test to `ai`'s evolving generic signature — it now requires a
// `CONTEXT` type argument and a `context` field that the tools never use.
interface ExecOptions {
  toolCallId: string;
  messages: unknown[];
}

interface AnyTool {
  execute?: (
    input: Record<string, unknown>,
    options: ExecOptions
  ) => Promise<unknown> | unknown;
  needsApproval?: unknown;
  description?: unknown;
  title?: unknown;
  inputSchema?: unknown;
}

const stubExecOptions = (): ExecOptions => ({
  messages: [],
  toolCallId: "test-call",
});

const exec = async (
  t: unknown,
  input: Record<string, unknown>
): Promise<unknown> => {
  const candidate = t as AnyTool | undefined;

  if (!candidate) {
    throw new Error("tool was not present in the returned set");
  }

  if (typeof candidate.execute !== "function") {
    throw new TypeError("tool has no execute function");
  }

  return await candidate.execute(input, stubExecOptions());
};

const newFiles = () => new Files({ adapter: fakeAdapter() });

const modelToolCall = (toolName: string, input: Record<string, unknown>) => ({
  input: JSON.stringify(input),
  toolCallId: toolName,
  toolName,
  type: "tool-call" as const,
});

// Compile-time regression check, enforced by `bun run types` (bun check
// covers `test/**`): the tool records must be assignable to `ai`'s `ToolSet`, an
// index-signature record. An `interface` has no implicit index signature, so
// declaring `FileTools` as one broke `generateText({ tools })` and friends.
describe("AI SDK ToolSet compatibility", () => {
  test("createFileTools() feeds generateText, streamText, and ToolLoopAgent", () => {
    const files = newFiles();
    const all: ToolSet = createFileTools({ files });
    const readOnly: ToolSet = createFileTools({ files, readOnly: true });

    // The `boolean` overload returns the `FileTools | ReadOnlyFileTools` union.
    const either = (readOnlyFlag: boolean): ToolSet =>
      createFileTools({ files, readOnly: readOnlyFlag });

    const writeTools = new Set([
      "uploadFile",
      "deleteFile",
      "copyFile",
      "signUploadUrl",
    ]);

    // Never called: these only have to typecheck. The agent mirrors the
    // `toolApproval` function example in docs/ai/vercel.mdx.
    const wire = (model: LanguageModel) => [
      generateText({ model, prompt: "", tools: createFileTools({ files }) }),
      streamText({
        model,
        prompt: "",
        tools: createFileTools({ files, readOnly: true }),
      }),
      new ToolLoopAgent({
        model,
        toolApproval: ({ toolCall }) =>
          writeTools.has(toolCall.toolName) ? "user-approval" : undefined,
        tools: createFileTools({ files }),
      }),
    ];

    expect(Object.keys(all)).toHaveLength(8);
    expect(Object.keys(readOnly)).toHaveLength(4);
    expect(Object.keys(either(false))).toHaveLength(8);
    expect(wire).toBeInstanceOf(Function);
  });
});

describe("createFileTools", () => {
  test("returns all eight tools by default", () => {
    const tools = createFileTools({ files: newFiles() });
    expect(Object.keys(tools).toSorted()).toEqual(
      [
        "copyFile",
        "deleteFile",
        "downloadFile",
        "getFileMetadata",
        "getFileUrl",
        "listFiles",
        "signUploadUrl",
        "uploadFile",
      ].toSorted()
    );
  });

  test("readOnly: true strips every write tool", () => {
    const tools = createFileTools({ files: newFiles(), readOnly: true });
    expect(Object.keys(tools).toSorted()).toEqual(
      ["downloadFile", "getFileMetadata", "getFileUrl", "listFiles"].toSorted()
    );
    expect("uploadFile" in tools).toBe(false);
    expect("deleteFile" in tools).toBe(false);
    expect("copyFile" in tools).toBe(false);
    expect("signUploadUrl" in tools).toBe(false);
  });

  test("write tools default to needsApproval=true; reads do not set it", () => {
    const tools = createFileTools({ files: newFiles() });
    expect((tools.uploadFile as AnyTool).needsApproval).toBe(true);
    expect((tools.deleteFile as AnyTool).needsApproval).toBe(true);
    expect((tools.copyFile as AnyTool).needsApproval).toBe(true);
    expect((tools.signUploadUrl as AnyTool).needsApproval).toBe(true);
    expect((tools.listFiles as AnyTool).needsApproval).toBeUndefined();
    expect((tools.downloadFile as AnyTool).needsApproval).toBeUndefined();
  });

  test("requireApproval: false clears needsApproval on every write tool", () => {
    const tools = createFileTools({
      files: newFiles(),
      requireApproval: false,
    });

    expect((tools.uploadFile as AnyTool).needsApproval).toBe(false);
    expect((tools.deleteFile as AnyTool).needsApproval).toBe(false);
    expect((tools.copyFile as AnyTool).needsApproval).toBe(false);
    expect((tools.signUploadUrl as AnyTool).needsApproval).toBe(false);
  });

  test("requireApproval object resolves per-tool with default true for unspecified writes", () => {
    const tools = createFileTools({
      files: newFiles(),
      requireApproval: {
        deleteFile: true,
        uploadFile: false,
      },
    });

    expect((tools.uploadFile as AnyTool).needsApproval).toBe(false);
    expect((tools.deleteFile as AnyTool).needsApproval).toBe(true);
    expect((tools.copyFile as AnyTool).needsApproval).toBe(true);
    expect((tools.signUploadUrl as AnyTool).needsApproval).toBe(true);
  });

  test("overrides patch tool fields without dropping required props", () => {
    const tools = createFileTools({
      files: newFiles(),
      overrides: {
        deleteFile: { needsApproval: false, title: "Remove file" },
        downloadFile: { description: "Custom description" },
      },
    });

    expect((tools.downloadFile as AnyTool).description).toBe(
      "Custom description"
    );
    expect((tools.downloadFile as AnyTool).inputSchema).toBeDefined();
    expect((tools.downloadFile as AnyTool).execute).toBeInstanceOf(Function);
    expect((tools.deleteFile as AnyTool).needsApproval).toBe(false);
    expect((tools.deleteFile as AnyTool).title).toBe("Remove file");
  });

  test("an undefined override value keeps the tool's own value", () => {
    const tools = createFileTools({
      files: newFiles(),
      overrides: {
        deleteFile: { description: undefined, needsApproval: undefined },
      },
    });

    // An explicit `undefined` must not strip the approval gate (or the
    // description the model sees) off a write tool.
    expect((tools.deleteFile as AnyTool).needsApproval).toBe(true);
    expect((tools.deleteFile as AnyTool).description).toBe(
      "Permanently delete a file from the configured bucket."
    );
  });

  test("overrides for unknown tool names are ignored", () => {
    const tools = createFileTools({
      files: newFiles(),
      overrides: {
        // @ts-expect-error — unknown keys are typed out; runtime guard still drops them for JS callers
        notATool: { description: "noop" },
      },
    });

    expect("notATool" in tools).toBe(false);
  });

  test("uploadFile + listFiles + getFileMetadata round-trip via the fake adapter", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });

    const upload = (await exec(tools.uploadFile, {
      content: "hello world",
      contentType: "text/plain",
      key: "report.txt",
      metadata: { tenant: "acme" },
    })) as { key: string; size: number; contentType: string; etag?: string };

    expect(upload.key).toBe("report.txt");
    expect(upload.size).toBe("hello world".length);
    expect(upload.contentType).toBe("text/plain");
    expect(upload.etag).toBeTruthy();

    const list = (await exec(tools.listFiles, {})) as {
      items: { contentType: string; key: string; size: number }[];
      cursor?: string;
    };

    expect(list.items.map((i) => i.key)).toEqual(["report.txt"]);
    expect(list.items[0]?.size).toBe("hello world".length);
    expect(list.items[0]?.contentType).toBe("text/plain");
    expect(list.items[0]).not.toHaveProperty("type");

    const meta = (await exec(tools.getFileMetadata, {
      key: "report.txt",
    })) as {
      contentType: string;
      metadata?: Record<string, string>;
      size: number;
    };

    expect(meta.metadata).toEqual({ tenant: "acme" });
    expect(meta.size).toBe("hello world".length);
    expect(meta.contentType).toBe("text/plain");
    expect(meta).not.toHaveProperty("type");
  });

  test("downloadFile returns UTF-8 text by default", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });
    await exec(tools.uploadFile, { content: "hello", key: "a.txt" });

    const result = (await exec(tools.downloadFile, { key: "a.txt" })) as {
      content: string;
      contentType: string;
      encoding: "text" | "base64";
      size: number;
    };

    expect(result.encoding).toBe("text");
    expect(result.content).toBe("hello");
    expect(result.size).toBe(5);
    expect(result.contentType).toBeString();
    expect(result).not.toHaveProperty("type");
  });

  test("downloadFile with binary=true returns base64 bytes that round-trip", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });

    const raw = new Uint8Array([0, 1, 2, 254, 255]);
    await files.upload("blob.bin", raw);

    const result = (await exec(tools.downloadFile, {
      binary: true,
      key: "blob.bin",
    })) as { content: string; encoding: "text" | "base64" };

    expect(result.encoding).toBe("base64");

    const decoded = Uint8Array.from(
      atob(result.content),
      (c) => c.codePointAt(0) ?? 0
    );

    expect([...decoded]).toEqual([...raw]);
  });

  test("downloadFile rejects when size exceeds maxBytes before transfer", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });
    await exec(tools.uploadFile, { content: "abcdefghij", key: "big.txt" });

    try {
      await exec(tools.downloadFile, { key: "big.txt", maxBytes: 4 });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toMatch(/maxBytes/u);
    }
  });

  test("downloadFile enforces maxBytes on the bytes read, not just head()", async () => {
    // head() under-reports (or the object was replaced after it ran): the
    // pre-check passes, so the cap must hold while streaming the body.
    const base = fakeAdapter();
    let cancelled = false;

    const lying = {
      ...base,
      download: async (key: string, opts?: DownloadOptions) => {
        const file = await base.download(key, opts);
        const inner = file.stream();
        const reader = inner.getReader();

        return {
          ...file,
          stream: () =>
            new ReadableStream<Uint8Array>({
              cancel: () => {
                cancelled = true;

                return reader.cancel();
              },
              // One byte per pull, so the cap trips mid-body.
              pull: async (controller) => {
                const { done, value } = await reader.read();

                if (done) {
                  controller.close();

                  return;
                }

                for (const byte of value) {
                  controller.enqueue(new Uint8Array([byte]));
                }
              },
            }),
        };
      },
      head: async (key: string) => ({ ...(await base.head(key)), size: 1 }),
    };

    const files = new Files({ adapter: lying });
    const tools = createFileTools({ files });
    await files.upload("big.txt", "abcdefghij");

    for (const binary of [false, true]) {
      cancelled = false;

      try {
        // eslint-disable-next-line no-await-in-loop -- one download per encoding
        await exec(tools.downloadFile, { binary, key: "big.txt", maxBytes: 4 });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).message).toBe(
          'File "big.txt" is at least 5 bytes which exceeds the maxBytes limit of 4. Pass a larger maxBytes or use getFileUrl to delegate to the client.'
        );
      }

      expect(cancelled).toBe(true);
    }

    // At or under the cap it still reads the whole body.
    const ok = (await exec(tools.downloadFile, {
      key: "big.txt",
      maxBytes: 10,
    })) as { content: string; size: number };

    expect(ok).toMatchObject({ content: "abcdefghij", size: 10 });
  });

  test("downloadFile still reports the size error when cancelling the stream fails", async () => {
    const base = fakeAdapter();

    const failingCancel = {
      ...base,
      download: async (key: string, opts?: DownloadOptions) => ({
        ...(await base.download(key, opts)),
        stream: () =>
          new ReadableStream<Uint8Array>({
            cancel: () => {
              throw new Error("cancel failed");
            },
            start: (controller) => {
              controller.enqueue(new TextEncoder().encode("abcdefghij"));
            },
          }),
      }),
      head: async (key: string) => ({ ...(await base.head(key)), size: 1 }),
    };

    const files = new Files({ adapter: failingCancel });
    const tools = createFileTools({ files });
    await files.upload("big.txt", "abcdefghij");

    try {
      await exec(tools.downloadFile, { key: "big.txt", maxBytes: 4 });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toMatch(/maxBytes limit of 4/u);
    }
  });

  test("downloadFile rejects maxBytes above the hard tool ceiling", async () => {
    const tools = createFileTools({ files: newFiles() });

    try {
      await exec(tools.downloadFile, {
        key: "anything.txt",
        maxBytes: MAX_DOWNLOAD_BYTES + 1,
      });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).message).toMatch(/maxBytes/u);
      // A refusal, so never retried as a backend failure.
      expect((error as FilesError).code).toBe("Invalid");
    }
  });

  test("uploadFile with malformed base64 is Invalid, not a raw DOMException", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });
    await expect(
      exec(tools.uploadFile, {
        content: "not base64!!",
        encoding: "base64",
        key: "bad.bin",
      })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("uploadFile with encoding=base64 decodes binary content", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });

    const raw = new Uint8Array([10, 20, 30, 40, 50]);
    let binary = "";

    for (const b of raw) {
      binary += String.fromCodePoint(b);
    }

    const base64 = btoa(binary);

    await exec(tools.uploadFile, {
      content: base64,
      contentType: "application/octet-stream",
      encoding: "base64",
      key: "binary.dat",
    });

    const stored = await files.download("binary.dat");
    const buf = await stored.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(raw);
  });

  test("copyFile and deleteFile mutate the bucket", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });
    await exec(tools.uploadFile, { content: "payload", key: "src.txt" });

    const copyResult = (await exec(tools.copyFile, {
      from: "src.txt",
      to: "dst.txt",
    })) as { copied: boolean; from: string; to: string };

    expect(copyResult).toEqual({
      copied: true,
      from: "src.txt",
      to: "dst.txt",
    });
    const dstFile = await files.download("dst.txt");
    expect(await dstFile.text()).toBe("payload");

    const deleteResult = (await exec(tools.deleteFile, {
      key: "src.txt",
    })) as { deleted: boolean; key: string };

    expect(deleteResult).toEqual({ deleted: true, key: "src.txt" });

    try {
      await files.download("src.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("getFileUrl forwards expiresIn to the adapter", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });
    await exec(tools.uploadFile, { content: "x", key: "u.txt" });

    const result = (await exec(tools.getFileUrl, {
      expiresIn: 60,
      key: "u.txt",
    })) as { key: string; url: string };

    expect(result.key).toBe("u.txt");
    expect(result.url).toContain("expires=60");
  });

  test("signUploadUrl returns a SignedUpload descriptor", async () => {
    const files = newFiles();
    const tools = createFileTools({ files });

    const result = (await exec(tools.signUploadUrl, {
      expiresIn: 120,
      key: "upload.bin",
    })) as { method: string; url: string };

    expect(result.method).toBe("PUT");
    expect(result.url).toMatch(/^https:\/\/fake\.local/u);
  });

  test("a call with an argument the tool doesn't have is refused before it runs", async () => {
    const files = newFiles();
    await files.upload("a.txt", "hello");

    const model = new MockLanguageModelV4({
      doGenerate: {
        content: [
          modelToolCall("signUploadUrl", {
            expiresIn: 60,
            key: "upload.bin",
            max_size: 10,
          }),
          modelToolCall("deleteFile", { dryRun: true, key: "a.txt" }),
        ],
        finishReason: { raw: undefined, unified: "tool-calls" },
        usage: {
          inputTokens: {
            cacheRead: undefined,
            cacheWrite: undefined,
            noCache: undefined,
            total: undefined,
          },
          outputTokens: {
            reasoning: undefined,
            text: undefined,
            total: undefined,
          },
        },
        warnings: [],
      },
    });

    const { content } = await generateText({
      model,
      prompt: "sign an upload, then delete a.txt",
      tools: createFileTools({ files, requireApproval: false }),
    });

    const failures = content.flatMap((part) =>
      part.type === "tool-error" ? [String(part.error)] : []
    );

    expect(failures).toHaveLength(2);
    expect(failures[0]).toContain("max_size");
    expect(failures[1]).toContain("dryRun");
    expect(await files.exists("a.txt")).toBe(true);
  });
});
