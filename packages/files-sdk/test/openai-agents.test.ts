import { describe, expect, test } from "bun:test";

import { Agent, RunContext, Runner, Usage } from "@openai/agents";
import type { Tool } from "@openai/agents";

import { Files, FilesError } from "../src/index.js";
import {
  agentsCopyFile,
  agentsDeleteFile,
  agentsDownloadFile,
  agentsGetFileMetadata,
  agentsGetFileUrl,
  agentsListFiles,
  agentsSignUploadUrl,
  agentsUploadFile,
  createAgentsFileTools,
} from "../src/openai/index.js";
import { fakeAdapter } from "./fake-adapter.js";

const newFiles = () => new Files({ adapter: fakeAdapter() });

interface AgentTool {
  type: "function";
  name: string;
  description: string;
  parameters: unknown;
  strict: boolean;
  needsApproval: (...args: unknown[]) => Promise<boolean>;
  invoke: (runContext: RunContext, input: string) => Promise<unknown>;
}

const asTool = (t: unknown): AgentTool => t as AgentTool;

const invoke = async (
  t: unknown,
  input: Record<string, unknown>
): Promise<unknown> => {
  const tool = asTool(t);
  const ctx = new RunContext();

  return await tool.invoke(ctx, JSON.stringify(input));
};

const approval = async (t: unknown): Promise<boolean> => {
  const tool = asTool(t);
  const ctx = new RunContext();

  return await tool.needsApproval(ctx, {}, "test-call");
};

// A model that calls one tool with `args`, then answers.
const modelCalling = (name: string, args: Record<string, unknown>) => {
  let turn = 0;

  return {
    getResponse: () => {
      turn += 1;

      return Promise.resolve(
        turn === 1
          ? {
              output: [
                {
                  arguments: JSON.stringify(args),
                  callId: "c1",
                  name,
                  status: "completed",
                  type: "function_call",
                },
              ],
              usage: new Usage(),
            }
          : {
              output: [
                {
                  content: [{ text: "done", type: "output_text" }],
                  role: "assistant",
                  status: "completed",
                  type: "message",
                },
              ],
              usage: new Usage(),
            }
      );
    },
  };
};

// OpenAI strict mode (the Agents SDK's default for Zod parameters) rejects a
// tool definition unless every object schema sets `additionalProperties:
// false` and lists every property in `required`. Collect each violation with
// its JSON path so a failure names the offending node.
const strictViolations = (node: unknown, at = "$"): string[] => {
  if (Array.isArray(node)) {
    return node.flatMap((item, i) => strictViolations(item, `${at}[${i}]`));
  }

  if (node === null || typeof node !== "object") {
    return [];
  }

  const schema = node as Record<string, unknown>;
  const out: string[] = [];
  const properties = (schema.properties ?? {}) as Record<string, unknown>;

  if (schema.type === "object") {
    if (schema.additionalProperties !== false) {
      out.push(`${at}: additionalProperties must be false`);
    }

    const required = Array.isArray(schema.required) ? schema.required : [];

    for (const name of Object.keys(properties)) {
      if (!required.includes(name)) {
        out.push(`${at}.properties.${name}: must be required`);
      }
    }
  }

  for (const [key, value] of Object.entries(schema)) {
    if (key === "properties") {
      for (const [name, prop] of Object.entries(properties)) {
        out.push(...strictViolations(prop, `${at}.properties.${name}`));
      }
    } else {
      out.push(...strictViolations(value, `${at}.${key}`));
    }
  }

  return out;
};

describe("createAgentsFileTools", () => {
  test("every emitted parameters schema is OpenAI strict-mode valid", () => {
    const tools = createAgentsFileTools({ files: newFiles() });

    for (const [name, tool] of Object.entries(tools)) {
      const t = asTool(tool);
      expect(t.strict).toBe(true);
      expect({ name, violations: strictViolations(t.parameters) }).toEqual({
        name,
        violations: [],
      });
    }
  });

  test("uploadFile drops the free-form metadata map strict mode can't express", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });

    const params = asTool(tools.uploadFile).parameters as {
      properties: Record<string, unknown>;
    };

    expect(Object.keys(params.properties)).not.toContain("metadata");

    // A strict-mode model passes `null` for every optional argument.
    const uploaded = (await invoke(tools.uploadFile, {
      cacheControl: null,
      content: "hi",
      contentType: null,
      encoding: null,
      key: "strict.txt",
    })) as { key: string; size: number };

    expect(uploaded).toMatchObject({ key: "strict.txt", size: 2 });
    const stored = await files.download("strict.txt");
    expect(await stored.text()).toBe("hi");
  });

  test("strictViolations flags an open record", () => {
    expect(
      strictViolations({
        properties: {
          metadata: {
            additionalProperties: { type: "string" },
            type: "object",
          },
        },
        required: [],
        type: "object",
      })
    ).toEqual([
      "$: additionalProperties must be false",
      "$.properties.metadata: must be required",
      "$.properties.metadata: additionalProperties must be false",
    ]);
  });

  test("the tool record fits a string-keyed record of agent tools", () => {
    // Compile-time regression check (bun check covers test/**): an `interface` has
    // no implicit index signature, so it wouldn't be assignable here.
    const record: Record<string, Tool> = createAgentsFileTools({
      files: newFiles(),
    });

    const agent = new Agent({ name: "files", tools: Object.values(record) });
    expect(agent.tools).toHaveLength(8);
  });

  test("returns all eight tools by default", () => {
    const tools = createAgentsFileTools({ files: newFiles() });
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

  test("readOnly: true strips write tools", () => {
    const tools = createAgentsFileTools({
      files: newFiles(),
      readOnly: true,
    });

    expect(Object.keys(tools).toSorted()).toEqual(
      ["downloadFile", "getFileMetadata", "getFileUrl", "listFiles"].toSorted()
    );
    expect("uploadFile" in tools).toBe(false);
  });

  test("each tool has the @openai/agents shape", () => {
    const tools = createAgentsFileTools({ files: newFiles() });

    for (const [name, tool] of Object.entries(tools)) {
      const t = asTool(tool);
      expect(t.type).toBe("function");
      expect(t.name).toBe(name);
      expect(typeof t.description).toBe("string");
      expect(t.parameters).toBeDefined();
      expect(typeof t.invoke).toBe("function");
      expect(typeof t.needsApproval).toBe("function");
    }
  });

  test("write tools default to needsApproval=true; reads to false", async () => {
    const tools = createAgentsFileTools({ files: newFiles() });
    expect(await approval(tools.uploadFile)).toBe(true);
    expect(await approval(tools.deleteFile)).toBe(true);
    expect(await approval(tools.copyFile)).toBe(true);
    expect(await approval(tools.signUploadUrl)).toBe(true);
    expect(await approval(tools.listFiles)).toBe(false);
    expect(await approval(tools.downloadFile)).toBe(false);
  });

  test("requireApproval: false clears every write", async () => {
    const tools = createAgentsFileTools({
      files: newFiles(),
      requireApproval: false,
    });

    expect(await approval(tools.uploadFile)).toBe(false);
    expect(await approval(tools.deleteFile)).toBe(false);
    expect(await approval(tools.copyFile)).toBe(false);
    expect(await approval(tools.signUploadUrl)).toBe(false);
  });

  test("requireApproval object resolves per-tool with default true for unspecified writes", async () => {
    const tools = createAgentsFileTools({
      files: newFiles(),
      requireApproval: { deleteFile: true, uploadFile: false },
    });

    expect(await approval(tools.uploadFile)).toBe(false);
    expect(await approval(tools.deleteFile)).toBe(true);
    expect(await approval(tools.copyFile)).toBe(true);
    expect(await approval(tools.signUploadUrl)).toBe(true);
  });

  test("invoke: upload + list + download round-trip via fake adapter", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });

    const uploaded = (await invoke(tools.uploadFile, {
      content: "hello world",
      contentType: "text/plain",
      key: "report.txt",
    })) as { key: string; size: number };

    expect(uploaded.key).toBe("report.txt");
    expect(uploaded.size).toBe("hello world".length);

    const listed = (await invoke(tools.listFiles, {})) as {
      items: { key: string }[];
    };

    expect(listed.items.map((i) => i.key)).toEqual(["report.txt"]);

    const downloaded = (await invoke(tools.downloadFile, {
      key: "report.txt",
    })) as { content: string };

    expect(downloaded.content).toBe("hello world");
  });

  test("FilesError from executor reaches the model through the pack's errorFunction", async () => {
    // The Agents SDK turns an execute() error into a model-visible string
    // rather than rethrowing, so the model can self-correct on the next turn.
    // Since 0.19 its default `errorFunction` leaves the error out of that
    // string, so every tool passes its own. We verify the FilesError message
    // reaches the model.
    const files = newFiles();
    const tools = createAgentsFileTools({ files });
    await invoke(tools.uploadFile, { content: "abcdefghij", key: "big.txt" });

    const result = (await invoke(tools.downloadFile, {
      key: "big.txt",
      maxBytes: 4,
    })) as string;

    expect(typeof result).toBe("string");
    expect(result).toMatch(/maxBytes/u);
    expect(result).toMatch(/FilesError/u);
    // FilesError class is still exported and usable from the package
    expect(typeof FilesError).toBe("function");
  });

  test("bad arguments are reported as Invalid, without echoing them", async () => {
    // Regression: the Agents SDK rejects these before execute() with its own
    // error, which came back as "Provider: storage provider error".
    const { downloadFile } = createAgentsFileTools({ files: newFiles() });

    for (const input of [
      '{"key":"private-key","binary":null,"maxBytes":99999999}',
      '{"key":["private-key"]}',
      "{private-key",
    ]) {
      // eslint-disable-next-line no-await-in-loop -- one tool, one call at a time
      const result = await asTool(downloadFile).invoke(new RunContext(), input);

      expect(result).toStartWith(
        "An error occurred while running the tool. Error: FilesError: Invalid: "
      );
      expect(result).toContain("schema");
      expect(result).not.toContain("private-key");
    }
  });

  test("a call with an argument the tool doesn't have is refused before it runs", async () => {
    const files = newFiles();
    await files.upload("a.txt", "hello");
    const tools = createAgentsFileTools({ files, requireApproval: false });

    expect(
      await invoke(tools.signUploadUrl, {
        expiresIn: 60,
        key: "b.bin",
        max_size: 10,
      })
    ).toContain("FilesError: Invalid: ");
    expect(
      await invoke(tools.deleteFile, { dryRun: true, key: "a.txt" })
    ).toContain("FilesError: Invalid: ");
    expect(await files.exists("a.txt")).toBe(true);
  });

  test("model-visible failures omit raw provider diagnostics", async () => {
    const files = new Files({
      adapter: {
        ...fakeAdapter(),
        head: () =>
          Promise.reject(
            new FilesError("Unauthorized", "private.host /srv/private")
          ),
      },
    });

    const result = await invoke(createAgentsFileTools({ files }).downloadFile, {
      key: "a.txt",
    });

    expect(result).toContain("Unauthorized");
    expect(result).not.toContain("private");
  });

  test("overrides patch description and approval without dropping required props", async () => {
    const tools = createAgentsFileTools({
      files: newFiles(),
      overrides: {
        deleteFile: { needsApproval: false },
        listFiles: { description: "Custom list", needsApproval: true },
      },
    });

    expect(asTool(tools.listFiles).description).toBe("Custom list");
    expect(asTool(tools.listFiles).invoke).toBeInstanceOf(Function);
    // The tool is rebuilt with the override, so `needsApproval` stays the
    // function the Agents runner calls (a patched-on boolean would throw).
    expect(asTool(tools.deleteFile).needsApproval).toBeInstanceOf(Function);
    expect(await approval(tools.deleteFile)).toBe(false);
    expect(await approval(tools.listFiles)).toBe(true);
    // Untouched tools keep their defaults; an override beats requireApproval.
    expect(await approval(tools.uploadFile)).toBe(true);

    const gated = createAgentsFileTools({
      files: newFiles(),
      overrides: { copyFile: { needsApproval: true } },
      requireApproval: false,
    });

    expect(await approval(gated.copyFile)).toBe(true);
    expect(await approval(gated.deleteFile)).toBe(false);
  });

  test("an approval override runs through the Agents runner", async () => {
    const files = newFiles();
    await files.upload("a.txt", "hi");

    const tools = createAgentsFileTools({
      files,
      overrides: { deleteFile: { needsApproval: false } },
    });

    const agent = new Agent({
      instructions: "x",
      model: modelCalling("deleteFile", { key: "a.txt" }) as never,
      name: "files",
      tools: Object.values(tools),
    });

    await new Runner({ tracingDisabled: true }).run(agent, "go");
    expect(await files.exists("a.txt")).toBe(false);

    // And `true` on a read tool pauses the run for approval.
    const gated = createAgentsFileTools({
      files,
      overrides: { listFiles: { needsApproval: true } },
    });

    const paused = await new Runner({ tracingDisabled: true }).run(
      new Agent({
        instructions: "x",
        model: modelCalling("listFiles", {
          cursor: null,
          limit: null,
          prefix: null,
        }) as never,
        name: "files",
        tools: Object.values(gated),
      }),
      "go"
    );

    expect(paused.interruptions).toHaveLength(1);
  });

  test("overrides for unknown tool names are ignored", () => {
    const tools = createAgentsFileTools({
      files: newFiles(),
      overrides: {
        // @ts-expect-error — unknown keys typed out; runtime guard drops them
        notATool: { description: "noop" },
      },
    });

    expect("notATool" in tools).toBe(false);
  });

  test("getFileMetadata + getFileUrl + copyFile + signUploadUrl invocations", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });

    // The strict-mode uploadFile tool takes no metadata, so seed it directly.
    await files.upload("src.txt", "payload", {
      contentType: "text/plain",
      metadata: { tenant: "acme" },
    });

    const meta = (await invoke(tools.getFileMetadata, { key: "src.txt" })) as {
      key: string;
      size: number;
      metadata?: Record<string, string>;
    };

    expect(meta.key).toBe("src.txt");
    expect(meta.metadata).toEqual({ tenant: "acme" });

    const urlResult = (await invoke(tools.getFileUrl, {
      expiresIn: 90,
      key: "src.txt",
    })) as { key: string; url: string };

    expect(urlResult.url).toContain("expires=90");

    const copyResult = (await invoke(tools.copyFile, {
      from: "src.txt",
      to: "dst.txt",
    })) as { copied: boolean; from: string; to: string };

    expect(copyResult).toEqual({
      copied: true,
      from: "src.txt",
      to: "dst.txt",
    });

    const signResult = (await invoke(tools.signUploadUrl, {
      expiresIn: 120,
      key: "upload.bin",
    })) as { method: string; url: string };

    expect(signResult.method).toBe("PUT");
    expect(signResult.url).toMatch(/^https:\/\/fake\.local/u);

    const delResult = (await invoke(tools.deleteFile, { key: "src.txt" })) as {
      deleted: boolean;
      key: string;
    };

    expect(delResult).toEqual({ deleted: true, key: "src.txt" });
  });

  test("downloadFile binary=true returns base64 bytes", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });

    const raw = new Uint8Array([0, 1, 2, 254, 255]);
    await files.upload("blob.bin", raw);

    const result = (await invoke(tools.downloadFile, {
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

  test("uploadFile encoding=base64 decodes binary content", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });

    const raw = new Uint8Array([10, 20, 30, 40, 50]);
    let binary = "";

    for (const b of raw) {
      binary += String.fromCodePoint(b);
    }

    const base64 = btoa(binary);

    await invoke(tools.uploadFile, {
      content: base64,
      contentType: "application/octet-stream",
      encoding: "base64",
      key: "binary.dat",
    });

    const stored = await files.download("binary.dat");
    const buf = await stored.arrayBuffer();
    expect(new Uint8Array(buf)).toEqual(raw);
  });

  test("listFiles forwards prefix to underlying adapter", async () => {
    const files = newFiles();
    const tools = createAgentsFileTools({ files });
    await Promise.all(
      ["a/1.txt", "a/2.txt", "b/1.txt"].map((k) =>
        invoke(tools.uploadFile, { content: "x", key: k })
      )
    );

    const result = (await invoke(tools.listFiles, { prefix: "a/" })) as {
      items: { key: string }[];
    };

    expect(result.items.map((i) => i.key)).toEqual(["a/1.txt", "a/2.txt"]);
  });

  test("FilesError-passthrough surfaces as model-visible string for every executor", async () => {
    // NotFound error path — head() inside downloadFile fails with FilesError.
    // The pack's errorFunction hands it to the model.
    const tools = createAgentsFileTools({ files: newFiles() });

    const result = (await invoke(tools.downloadFile, {
      key: "missing.txt",
    })) as string;

    expect(typeof result).toBe("string");
    expect(result).toMatch(/missing\.txt|not found|FilesError/u);
  });

  test("every tool answers a failed call with the reason, not the SDK's fixed sentence", async () => {
    // `{` is not JSON, so each tool fails before `execute` runs. The Agents
    // SDK's own default would answer "An error occurred while running the
    // tool." and nothing else.
    const tools = createAgentsFileTools({ files: newFiles() });

    const results = await Promise.all(
      Object.values(tools).map((t) => asTool(t).invoke(new RunContext(), "{"))
    );

    expect(results).toHaveLength(8);

    for (const result of results) {
      expect(result).toMatch(
        /^An error occurred while running the tool\. Error: \w+: /u
      );
    }
  });

  test("cherry-picked factories take a description, and needsApproval on reads too", async () => {
    const files = newFiles();

    const list = agentsListFiles(files, {
      description: "Mine",
      needsApproval: true,
    });

    expect(asTool(list).description).toBe("Mine");
    expect(await approval(list)).toBe(true);
    const del = agentsDeleteFile(files, { description: "Remove" });
    expect(asTool(del).description).toBe("Remove");
    expect(await approval(del)).toBe(true);
  });

  test("cherry-picked individual factories work and accept needsApproval", async () => {
    const files = newFiles();

    const list = agentsListFiles(files);
    const upload = agentsUploadFile(files, { needsApproval: false });
    const download = agentsDownloadFile(files);
    const meta = agentsGetFileMetadata(files);
    const url = agentsGetFileUrl(files);
    const del = agentsDeleteFile(files, { needsApproval: false });
    const copy = agentsCopyFile(files, { needsApproval: false });
    const sign = agentsSignUploadUrl(files, { needsApproval: false });

    // Each is a fully-formed agents tool
    for (const t of [list, upload, download, meta, url, del, copy, sign]) {
      expect(asTool(t).type).toBe("function");
      expect(typeof asTool(t).invoke).toBe("function");
    }

    // needsApproval honored on the cherry-picked write tools
    expect(await approval(upload)).toBe(false);
    expect(await approval(del)).toBe(false);
    expect(await approval(copy)).toBe(false);
    expect(await approval(sign)).toBe(false);

    // Round-trip through the cherry-picked instances
    await invoke(upload, { content: "hello", key: "a.txt" });
    const listed = (await invoke(list, {})) as { items: { key: string }[] };
    expect(listed.items.map((i) => i.key)).toEqual(["a.txt"]);
  });
});
