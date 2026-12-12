// The store-level svelte suite (use-files-svelte.test.ts) never imports the real
// Svelte runtime — it reads the hand-rolled `writable` directly. This suite
// closes that gap: it compiles a real `.svelte` component through the Svelte 5
// compiler and mounts it under happy-dom, so the binding actually runs through
// Svelte's client runtime and `$store` auto-subscription. That's the only thing
// that proves the custom `writable` is structurally compatible with `Readable`
// (the type-only contract the binding leans on) inside a component.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import path from "node:path";

import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { plugin } from "bun";
import { compile } from "svelte/compiler";

import type { Transport } from "../src/client/transport.js";
import type { Adapter } from "../src/index.js";
import type { UseFilesReturn } from "../src/svelte/use-files.js";

// Bun's *bundler* can't compile Svelte (hence the store-based binding), but a
// runtime loader plugin can. Registered before the dynamic `import()` below so
// it intercepts the `.svelte` fixture.
plugin({
  name: "svelte-loader",
  setup(build) {
    build.onLoad({ filter: /\.svelte$/u }, async (args) => {
      const source = await Bun.file(args.path).text();

      const { js } = compile(source, {
        filename: args.path,
        generate: "client",
      });

      return { contents: js.code, loader: "js" };
    });
  },
});

// happy-dom swaps in its own `TransformStream`, which Bun's native
// `ReadableStream#pipeThrough` rejects; the in-process gateway these tests call
// pipes upload bodies through one (it runs server-side for real), so keep Bun's.
const { TransformStream: NativeTransformStream } = globalThis;

const svelteRoot = path.dirname(
  Bun.resolveSync("svelte/package.json", import.meta.dir)
);

beforeAll(async () => {
  GlobalRegistrator.register();
  globalThis.TransformStream = NativeTransformStream;

  // A compiled component imports `svelte/internal/init-operations` for its
  // side effect: caching the DOM accessors the client runtime walks nodes
  // with. Only the `browser` condition maps that specifier to the real
  // module. Bun resolves the server no-op, and mounting then fails with
  // `invalid_bundler_config`. Load the browser module by path here, where
  // happy-dom's `window` and `document` exist for it to read.
  await import(path.join(svelteRoot, "src/internal/init-operations.js"));
});

afterAll(() => GlobalRegistrator.unregister());

// `import("svelte")` resolves to the *server* build (its `default` condition),
// where `mount` throws. Reach the client entry by absolute path instead — its
// deep internals (the scheduler, etc.) still resolve to the same files the
// compiled component's `svelte/internal/client` imports, so reactivity is shared.
const svelteClient = path.join(svelteRoot, "src/index-client.js");

const { mount, unmount, flushSync } = await import(svelteClient);
const { createFiles } = await import("../src/index.js");
const { createFilesRouter } = await import("../src/api/index.js");
const { memory } = await import("../src/memory/index.js");
const probeModule = await import("./fixtures/use-files-probe.svelte");
const Probe = probeModule.default;
const listProbeModule = await import("./fixtures/use-list-probe.svelte");
const ListProbe = listProbeModule.default;

const config = (adapter: Adapter) => {
  const router = createFilesRouter({
    allowedOrigins: () => true,
    files: createFiles({ adapter }),
    operations: ["head", "upload", "download"],
    secret: "svelte-component-secret",
  });

  // Route both surfaces at the in-memory router so nothing hits happy-dom's
  // real networked `fetch`.
  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    router.handle(new Request(input, init))) as typeof fetch;

  const transport: Transport = async (req) => {
    const raw = req.body as Blob | Uint8Array<ArrayBuffer> | null;
    const total = raw instanceof Blob ? raw.size : (raw?.byteLength ?? 0);
    req.onProgress?.(total, total);

    const res = await router.handle(
      new Request(req.url, {
        body: raw,
        headers: req.headers,
        method: req.method,
      })
    );

    return { status: res.status, text: await res.text() };
  };

  return { endpoint: "https://app.test/api/files", fetchImpl, transport };
};

const cell = (target: Element, id: string): string =>
  target.querySelector(`[data-testid="${id}"]`)?.textContent ?? "";

describe("svelte useFiles inside a real component", () => {
  test("mounts, auto-subscribes, and reflects store changes in the DOM", async () => {
    // A detached target is enough — Svelte renders into it and `flushSync()`
    // drives effects regardless of whether it's attached to the document.
    const target = document.createElement("div");

    let files: UseFilesReturn | undefined;

    const component = mount(Probe, {
      props: {
        config: config(memory()),
        onReady: (f: UseFilesReturn) => {
          files = f;
        },
      },
      target,
    });

    // mounting ran `useFiles` inside the component without throwing, and the
    // initial render reflects each store's default straight through `$`.
    expect(files).toBeDefined();
    expect(cell(target, "uploading")).toBe("false");
    expect(cell(target, "fraction")).toBe("0");
    expect(cell(target, "error")).toBe("none");

    // a successful upload flows store -> DOM via auto-subscription: progress
    // settles at 1 and the in-flight flag returns to false.
    await files?.upload(new File(["hello"], "h.txt", { type: "text/plain" }));
    flushSync();
    expect(cell(target, "uploading")).toBe("false");
    expect(cell(target, "fraction")).toBe("1");
    expect(cell(target, "error")).toBe("none");

    // a failing verb surfaces through the error store into the DOM...
    await expect(files?.head("missing")).rejects.toMatchObject({
      code: "NotFound",
    });
    flushSync();
    expect(cell(target, "error")).toBe("NotFound");

    // ...and reset() clears it back out.
    files?.reset();
    flushSync();
    expect(cell(target, "error")).toBe("none");

    unmount(component);
  });
});

describe("svelte useList inside a real component", () => {
  test("destroying the component aborts its in-flight query", async () => {
    const aborted: string[] = [];

    // Every list call hangs until its signal aborts.
    const fetchImpl = ((_input: RequestInfo | URL, init?: RequestInit) =>
      // oxlint-disable-next-line promise/avoid-new -- settles only on abort
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted.push(JSON.parse(String(init.body)).prefix ?? "");
          reject(new Error("aborted"));
        });
      })) as typeof fetch;

    const target = document.createElement("div");

    const component = mount(ListProbe, {
      props: {
        config: { endpoint: "https://app.test/api/files", fetchImpl },
        prefix: "a/",
      },
      target,
    });

    flushSync();
    expect(cell(target, "loading")).toBe("true");
    // Let the `$` subscriptions outlive their tick (what arms the abort).
    await Bun.sleep(0);
    expect(aborted).toEqual([]);

    unmount(component);
    await Bun.sleep(0);
    expect(aborted).toEqual(["a/"]);
  });
});
