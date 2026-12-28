// oxlint-disable unicorn/no-await-expression-member -- asserting fields off awaited results is the natural shape here.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { createFilesRouter } from "../src/api/index.js";
import { createFilesClient } from "../src/client/index.js";
import { aggregate, initialState } from "../src/client/progress.js";
import type { SendRequest, Transport } from "../src/client/transport.js";
import {
  defaultTransport,
  fetchTransport,
  xhrTransport,
} from "../src/client/transport.js";
import { createUploadLedger } from "../src/client/upload-ledger.js";
import type { Adapter, Files } from "../src/index.js";
import { createFiles } from "../src/index.js";
import { FilesError } from "../src/internal/errors.js";
import { memory } from "../src/memory/index.js";
import { softDelete } from "../src/soft-delete/index.js";
import { versioning } from "../src/versioning/index.js";
import { fakeAdapter, withCapabilities } from "./fake-adapter.js";
import { unrangedResponse } from "./unranged-response.js";

const ENDPOINT = "https://app.test/api/files";

// A client whose fetch + upload transport forward into a real gateway, so the
// whole client↔server protocol round-trips against the memory adapter.
const clientFor = (adapter: Adapter, opts: { headers?: HeadersInit } = {}) => {
  const router = createFilesRouter({
    allowedOrigins: () => true,
    files: createFiles({ adapter }),
    operations: [
      "head",
      "exists",
      "list",
      "search",
      "url",
      "download",
      "upload",
      "delete",
      "copy",
      "move",
      "capabilities",
      "signedUploadUrl",
    ],
    secret: "client-secret",
  });

  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    router.handle(new Request(input, init))) as typeof fetch;

  const transport: Transport = async (req: SendRequest) => {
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

  return createFilesClient({
    endpoint: ENDPOINT,
    fetchImpl,
    transport,
    ...opts,
  });
};

// Read a search generator to the end, keeping its return value (which a
// `for await` loop drops).
const drain = async (
  it: AsyncGenerator<{ key: string }, { truncated: boolean }>
) => {
  const keys: string[] = [];
  let step = await it.next();

  while (!step.done) {
    keys.push(step.value.key);
    // oxlint-disable-next-line no-await-in-loop -- drain the generator to read its return value
    step = await it.next();
  }

  return { keys, truncated: step.value.truncated };
};

// An adapter method that runs into its `timeout`.
const timeOut = () =>
  Promise.reject(
    new FilesError("Provider", "too slow", undefined, {
      aborted: true,
      timedOut: true,
    })
  );

describe("createFilesClient — round-trip", () => {
  let adapter: Adapter;
  beforeEach(() => {
    adapter = memory();
  });

  test("keyless upload → download → text/blob", async () => {
    const client = clientFor(adapter);
    const progress: number[] = [];

    const outcome = await client.upload(
      new File(["hello world"], "greeting.txt", { type: "text/plain" }),
      { onProgress: (p) => progress.push(p.fraction) }
    );

    expect(outcome.size).toBe(11);
    expect(progress.at(-1)).toBe(1);

    const file = await client.download(outcome.key);
    expect(await file.text()).toBe("hello world");
    expect((await file.blob()).size).toBe(11);
  });

  test("a storage call that times out on the server says so, single or bulk", async () => {
    const client = clientFor({ ...adapter, head: timeOut, upload: timeOut });
    const flags = { aborted: true, code: "Provider", timedOut: true };
    await expect(client.head("a.txt")).rejects.toMatchObject(flags);
    expect((await client.head(["a.txt"])).errors?.[0]?.error).toMatchObject(
      flags
    );

    // Nobody cancelled the upload, so it ends as failed.
    const statuses: string[] = [];
    await expect(
      client.upload("a.txt", "x", {
        onProgress: (_total, files) => {
          statuses.push(files[0]?.status ?? "");
        },
      })
    ).rejects.toMatchObject(flags);
    expect(statuses.at(-1)).toBe("error");
  });

  test("explicit-key upload + head + url + exists + delete", async () => {
    const client = clientFor(adapter);

    const out = await client.upload("notes/a.txt", "alpha", {
      contentType: "text/plain",
    });

    expect(out.key).toBe("notes/a.txt");

    const head = await client.head("notes/a.txt");
    expect(head.size).toBe(5);
    expect(head.contentType).toStartWith("text/plain");
    // Metadata only — the bytes are always an explicit download().
    expect("text" in head).toBe(false);
    expect(await (await client.download("notes/a.txt")).text()).toBe("alpha");

    // A signer binds the gateway's forced disposition into its URL.
    const signer = clientFor(fakeAdapter());
    await signer.upload("notes/a.txt", "alpha");
    expect(await signer.url("notes/a.txt")).toContain("fake.local");
    expect(await client.exists("notes/a.txt")).toBe(true);
    await client.delete("notes/a.txt");
    expect(await client.exists("notes/a.txt")).toBe(false);
  });

  test("copy / move", async () => {
    const client = clientFor(adapter);
    await client.upload("a", "1");
    await client.copy("a", "b");
    expect(await client.exists("b")).toBe(true);
    await client.move("b", "c");
    expect(await client.exists("b")).toBe(false);
    expect(await client.exists("c")).toBe(true);
  });

  test("download with range", async () => {
    const client = clientFor(adapter);
    await client.upload("r.txt", "hello world");

    const file = await client.download("r.txt", {
      range: { end: 4, start: 0 },
    });

    expect(await file.text()).toBe("hello");
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const { response, state } = unrangedResponse();

    const files = createFilesClient({
      endpoint: "https://app.test/api/files",
      fetchImpl: (() => Promise.resolve(response)) as unknown as typeof fetch,
    });

    await expect(
      files.download("a.txt", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
    expect(state.cancelled).toBe(true);
  });

  test("list / listAll / search", async () => {
    const client = clientFor(adapter);
    await client.upload("docs/a", "1");
    await client.upload("docs/b", "2");
    await client.upload("other/c", "3");

    const page = await client.list({ prefix: "docs/" });
    expect(page.items).toHaveLength(2);

    const all: string[] = [];

    for await (const f of client.listAll()) {
      all.push(f.key);
    }

    expect(all).toHaveLength(3);

    const found: string[] = [];

    for await (const f of client.search("docs/*")) {
      found.push(f.key);
    }

    expect(found.toSorted()).toEqual(["docs/a", "docs/b"]);

    const re: string[] = [];

    for await (const f of client.search(/other/u)) {
      re.push(f.key);
    }

    expect(re).toEqual(["other/c"]);
  });

  test("search returns whether the gateway stopped early", async () => {
    const client = clientFor(adapter);
    await client.upload("a1", "1");
    await client.upload("a2", "2");
    await client.upload("a3", "3");

    expect(await drain(client.search("a*", { maxResults: 2 }))).toEqual({
      keys: ["a1", "a2"],
      truncated: true,
    });
    expect(await drain(client.search("a*"))).toEqual({
      keys: ["a1", "a2", "a3"],
      truncated: false,
    });
  });

  test("a range past the end is Invalid", async () => {
    const client = clientFor(adapter);
    await client.upload("r.txt", "hello");
    await expect(
      client.download("r.txt", { range: { end: 200, start: 100 } })
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("signedUploadUrl + capabilities", async () => {
    const signer = clientFor(
      withCapabilities(fakeAdapter(), { signedUpload: { supported: true } })
    );

    const signed = await signer.signedUploadUrl("k", { expiresIn: 60 });
    expect(signed.method).toBe("PUT");
    const caps = await clientFor(adapter).capabilities();
    expect(caps.delimiter).toBe("any");
  });

  test("bulk head / exists / delete / upload / download", async () => {
    const client = clientFor(adapter);
    await client.upload([
      { body: "1", key: "a" },
      { body: "2", key: "b" },
    ]);
    const heads = await client.head(["a", "b"]);
    expect(heads.results).toHaveLength(2);
    const ex = await client.exists(["a", "missing"]);
    expect(ex.existing).toEqual(["a"]);
    const dl = await client.download(["a", "b"]);
    expect(dl.results).toHaveLength(2);
    const del = await client.delete(["a", "b"]);
    expect(del.results).toEqual(["a", "b"]);
  });

  test("maps a 404 to a FilesError(NotFound)", async () => {
    const client = clientFor(adapter);
    await expect(client.head("nope")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("Invalid and Unsupported round-trip as 422s with their own codes", async () => {
    const refusing: Adapter = {
      ...fakeAdapter(),
      head: (key) =>
        Promise.reject(
          new FilesError(
            key === "bad" ? "Invalid" : "Unsupported",
            `refused ${key}`
          )
        ),
    };

    const client = clientFor(refusing);
    await expect(client.head("bad")).rejects.toMatchObject({
      code: "Invalid",
      permanent: true,
    });
    await expect(client.head("nope")).rejects.toMatchObject({
      code: "Unsupported",
      permanent: true,
    });
    // Bulk results carry each error's own code, revived the same way.
    const bulk = await client.head(["bad", "nope"]);
    expect(bulk.errors?.map((e) => e.error.code)).toEqual([
      "Invalid",
      "Unsupported",
    ]);
  });

  test("a wire code this client doesn't know degrades to Provider", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: (() =>
        Promise.resolve(
          Response.json(
            { error: { code: "FromTheFuture", message: "new" } },
            { status: 418 }
          )
        )) as unknown as typeof fetch,
    });

    await expect(client.head("k")).rejects.toMatchObject({
      code: "Provider",
      message: "new",
    });
  });

  test("auth headers are sent (lazy)", async () => {
    let seen = "";

    const router = createFilesRouter({
      authorize: ({ req }) => {
        seen = req.headers.get("authorization") ?? "";
      },
      files: createFiles({ adapter }),
      operations: ["exists"],
      secret: "s",
    });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: ((i: RequestInfo | URL, init?: RequestInit) =>
        router.handle(new Request(i, init))) as typeof fetch,
      headers: () => ({ authorization: "Bearer xyz" }),
    });

    await client.exists("k");
    expect(seen).toBe("Bearer xyz");
  });
});

describe("createFilesClient — picker refs of unknown size", () => {
  test("a NativeFileRef without a size presigns without one and uploads", async () => {
    const adapter = memory();
    const files = createFiles({ adapter });

    const router = createFilesRouter({
      allowedOrigins: () => true,
      files,
      maxUploadSize: 1024,
      operations: ["upload"],
      secret: "client-secret",
    });

    const presigned: unknown[] = [];
    const picked = "file:///cache/picked.txt";

    const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) => {
      // React Native's fetch reads a picker uri off disk.
      if (String(input) === picked) {
        return Promise.resolve(new Response("picked bytes"));
      }

      const payload = init?.body ? JSON.parse(String(init.body)) : undefined;

      if (payload?.op === "presign") {
        presigned.push(...payload.files);
      }

      return router.handle(new Request(input, init));
    }) as typeof fetch;

    const transport: Transport = async (req) => {
      const res = await router.handle(
        new Request(req.url, {
          body: req.body as Blob | null,
          headers: req.headers,
          method: req.method,
        })
      );

      return { status: res.status, text: await res.text() };
    };

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl,
      transport,
    });

    const out = await client.upload({
      name: "picked.txt",
      type: "text/plain",
      uri: picked,
    });

    // An unknown size is omitted — sending 0 would bind the token to 0 bytes.
    expect(presigned).toEqual([{ name: "picked.txt", type: "text/plain" }]);
    expect(out.size).toBe(12);
    expect(await (await files.download(out.key)).text()).toBe("picked bytes");

    // A known size is still declared (and bound).
    await client.upload({
      name: "b.txt",
      size: 12,
      type: "text/plain",
      uri: picked,
    });
    expect(presigned.at(-1)).toEqual({
      name: "b.txt",
      size: 12,
      type: "text/plain",
    });
  });
});

describe("createFilesClient — bulk partial failure", () => {
  test("delete-many surfaces per-key errors", async () => {
    const client = clientFor(fakeAdapter() as unknown as Adapter);
    await client.upload("ok", "1");
    const result = await client.delete(["ok", "fail/x"]);
    expect(result.results).toEqual(["ok"]);
    expect(result.errors?.[0]?.error).toBeInstanceOf(FilesError);
  });
});

describe("createFilesClient — remaining options and responses", () => {
  test("search forwards caseInsensitive", async () => {
    const client = clientFor(memory());
    await client.upload("Docs/A.txt", "1");
    await client.upload("other/b.txt", "2");
    expect(
      (await drain(client.search("docs/*", { caseInsensitive: true }))).keys
    ).toEqual(["Docs/A.txt"]);
    expect((await drain(client.search("docs/*"))).keys).toEqual([]);
  });

  test("url forwards responseContentDisposition", async () => {
    const base = fakeAdapter();
    const requested: (string | undefined)[] = [];

    const adapter: Adapter = {
      ...base,
      url: (key, opts) => {
        requested.push(opts?.responseContentDisposition);

        return base.url(key, opts);
      },
    };

    const client = clientFor(adapter);
    await client.upload("r.txt", "x");
    await client.url("r.txt", {
      responseContentDisposition: 'attachment; filename="report.txt"',
    });
    expect(requested).toEqual(['attachment; filename="report.txt"']);
  });

  test("a keyless upload whose complete returns neither a file nor an error is a Provider error", async () => {
    const router = createFilesRouter({
      allowedOrigins: () => true,
      files: createFiles({ adapter: memory() }),
      operations: ["upload"],
      secret: "client-secret",
    });

    // The gateway answers every op normally except `complete`, which comes
    // back empty: no finished file and no per-file error to revive.
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      const body = (await req.clone().json()) as { op: string };

      if (body.op === "complete") {
        return Response.json({ files: [] });
      }

      return router.handle(req);
    }) as typeof fetch;

    const transport: Transport = async (req: SendRequest) => {
      const res = await router.handle(
        new Request(req.url, {
          body: req.body as Blob | Uint8Array<ArrayBuffer> | null,
          headers: req.headers,
          method: req.method,
        })
      );

      return { status: res.status, text: await res.text() };
    };

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl,
      transport,
    });

    await expect(
      client.upload(new File(["x"], "k.txt", { type: "text/plain" }))
    ).rejects.toMatchObject({
      code: "Provider",
      message: "upload did not complete",
    });
  });
});

const okXhr = () => {
  type Listener = (event: ProgressEvent) => void;

  class FakeXHR {
    static instances: FakeXHR[] = [];
    /** Hold requests open (never dispatch load) so a signal can abort them. */
    static holdOpen = false;
    private readonly listeners: Record<string, Listener[]> = {};
    private readonly uploadListeners: Record<string, Listener[]> = {};
    upload = {
      addEventListener: (type: string, handler: Listener) => {
        (this.uploadListeners[type] ??= []).push(handler);
      },
    };
    status = 200;
    responseText = '{"ok":true}';
    method = "";
    url = "";
    headers: Record<string, string> = {};
    body: unknown;
    sent = false;
    constructor() {
      FakeXHR.instances.push(this);
    }
    addEventListener(type: string, handler: Listener) {
      (this.listeners[type] ??= []).push(handler);
    }
    open(method: string, url: string) {
      this.method = method;
      this.url = url;
    }
    setRequestHeader(k: string, v: string) {
      this.headers[k] = v;
    }
    send(body: unknown) {
      this.sent = true;
      this.body = body;

      if (FakeXHR.holdOpen) {
        return;
      }

      for (const handler of this.uploadListeners.progress ?? []) {
        handler({
          lengthComputable: true,
          loaded: 5,
          total: 5,
        } as ProgressEvent);
      }

      for (const handler of this.listeners.load ?? []) {
        handler({} as ProgressEvent);
      }
    }
    abort() {
      // Per spec, `abort()` before `send()` (OPENED state) fires no event.
      if (!this.sent) {
        return;
      }

      for (const handler of this.listeners.abort ?? []) {
        handler({} as ProgressEvent);
      }
    }
  }

  return FakeXHR;
};

describe("transport seam", () => {
  afterEach(() => {
    // @ts-expect-error -- test cleanup
    delete globalThis.XMLHttpRequest;
  });

  test("xhrTransport reports progress and returns the body (PUT)", async () => {
    const Fake = okXhr();
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Fake;
    const seen: number[] = [];

    const result = await xhrTransport({
      body: new Blob(["hello"]),
      headers: { "content-type": "text/plain" },
      method: "PUT",
      onProgress: (loaded) => seen.push(loaded),
      url: "https://x.test/put",
    });

    expect(result.status).toBe(200);
    expect(seen).toEqual([5]);
    expect(Fake.instances[0]?.headers["content-type"]).toBe("text/plain");
  });

  test("xhrTransport builds a POST FormData with fields then file", async () => {
    const Fake = okXhr();
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Fake;
    await xhrTransport({
      body: new Blob(["x"]),
      fields: { key: "uploads/x", policy: "p" },
      method: "POST",
      url: "https://s3.test/",
    });
    expect(Fake.instances[0]?.body).toBeInstanceOf(FormData);
    const form = Fake.instances[0]?.body as FormData;
    expect(form.get("key")).toBe("uploads/x");
    expect(form.get("file")).toBeInstanceOf(Blob);
  });

  test("xhrTransport rejects on an already-aborted signal", async () => {
    const Fake = okXhr();
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Fake;
    const controller = new AbortController();
    controller.abort();
    await expect(
      xhrTransport({
        body: new Blob(["x"]),
        method: "PUT",
        signal: controller.signal,
        url: "https://x.test/put",
      })
    ).rejects.toMatchObject({ aborted: true });
    // settled before any request was opened
    expect(Fake.instances).toHaveLength(0);
  });

  test("xhrTransport aborts an in-flight request when the signal fires", async () => {
    const Fake = okXhr();
    Fake.holdOpen = true;
    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Fake;
    const controller = new AbortController();

    const promise = xhrTransport({
      body: new Blob(["x"]),
      method: "PUT",
      signal: controller.signal,
      url: "https://x.test/put",
    });

    controller.abort();
    await expect(promise).rejects.toMatchObject({ aborted: true });
  });

  test("fetchTransport falls back without progress (PUT + POST)", async () => {
    const calls: { url: string; method?: string }[] = [];

    const fakeFetch = ((url: string, init: RequestInit) => {
      calls.push({ method: init.method, url });

      return Promise.resolve(new Response('{"ok":true}', { status: 200 }));
    }) as unknown as typeof fetch;

    const transport = fetchTransport(fakeFetch);
    const ends: number[] = [];
    await transport({
      body: new Blob(["abc"]),
      method: "PUT",
      onProgress: (l) => ends.push(l),
      url: "https://x.test/put",
    });
    expect(ends).toEqual([0, 3]);
    await transport({
      body: new Blob(["abc"]),
      fields: { a: "1" },
      method: "POST",
      url: "https://x.test/post",
    });
    expect(calls).toHaveLength(2);
  });

  test("defaultTransport picks fetch when XHR is absent", () => {
    expect(typeof defaultTransport(fetch)).toBe("function");
  });
});

describe("progress helpers", () => {
  test("aggregate + initialState", () => {
    const a = initialState(new File(["12345"], "a.txt"));
    a.loaded = 5;
    const b = initialState(new Blob(["123"]));
    expect(aggregate([a, b])).toEqual({ fraction: 5 / 8, loaded: 5, total: 8 });
    expect(aggregate([])).toEqual({ fraction: 0, loaded: 0, total: 0 });
    expect(b.name).toBe("blob");
  });
});

const pluginClientFor = (files: Files) => {
  const router = createFilesRouter({
    allowedOrigins: () => true,
    files,
    operations: [
      "versions",
      "restoreVersion",
      "trashed",
      "restoreTrashed",
      "purge",
      "delete",
    ],
    secret: "client-secret",
  });

  const fetchImpl = ((input: RequestInfo | URL, init?: RequestInit) =>
    router.handle(new Request(input, init))) as typeof fetch;

  const transport: Transport = async (req: SendRequest) => {
    const res = await router.handle(
      new Request(req.url, {
        body: req.body as Blob | Uint8Array<ArrayBuffer> | null,
        headers: req.headers,
        method: req.method,
      })
    );

    return { status: res.status, text: await res.text() };
  };

  return createFilesClient({ endpoint: ENDPOINT, fetchImpl, transport });
};

describe("createFilesClient — plugin verbs", () => {
  test("versions + restoreVersion (with and without an id)", async () => {
    const files = createFiles({ adapter: memory(), plugins: [versioning()] });
    await files.upload("n.txt", "v1");
    await files.upload("n.txt", "v2");
    const client = pluginClientFor(files);

    const versions = await client.versions("n.txt");
    expect(versions).toHaveLength(1);
    const [version] = versions;

    if (!version) {
      throw new Error("expected a version");
    }

    expect((await client.restoreVersion("n.txt", version.versionId)).key).toBe(
      "n.txt"
    );
    expect((await client.restoreVersion("n.txt")).key).toBe("n.txt");
  });

  test("trashed + restoreTrashed + purge (with and without a key)", async () => {
    const files = createFiles({ adapter: memory(), plugins: [softDelete()] });
    await files.upload("a.txt", "hi");
    await files.delete("a.txt");
    const client = pluginClientFor(files);

    expect((await client.trashed()).map((t) => t.key)).toEqual(["a.txt"]);
    expect((await client.restoreTrashed("a.txt")).key).toBe("a.txt");

    await files.delete("a.txt");
    await client.purge("a.txt");
    expect(await client.trashed()).toHaveLength(0);

    await files.upload("b.txt", "x");
    await files.delete("b.txt");
    await client.purge();
    expect(await client.trashed()).toHaveLength(0);
  });
});

test("the upload ledger keeps a cleared file out of its batch's later reports", () => {
  const ledger = createUploadLedger();
  const done = initialState(new File(["a"], "a.txt"));
  const running = initialState(new File(["b"], "b.txt"));
  done.status = "success";
  running.status = "uploading";

  expect(ledger.report([done, running])).toHaveLength(2);
  expect(ledger.clearFinished().map((entry) => entry.name)).toEqual(["b.txt"]);

  running.loaded = 1;
  const after = ledger.report([done, running]);
  expect(after.map((entry) => [entry.name, entry.loaded])).toEqual([
    ["b.txt", 1],
  ]);
});

test("a contentType override keeps the File in the upload state", async () => {
  const file = new File(["x"], "report.bin", { type: "text/plain" });
  const seen: unknown[] = [];

  const onProgress = (
    _: unknown,
    [state]: readonly { file: unknown; name: string; type: string }[]
  ) => {
    seen.push([state?.file === file, state?.name, state?.type]);
  };

  const client = clientFor(memory());

  await client.upload("k", file, {
    contentType: "application/pdf",
    onProgress,
  });
  await client.upload(
    [{ body: file, contentType: "application/pdf", key: "k" }],
    { onProgress }
  );

  // Every report, whichever upload it came from, describes the same file.
  expect(new Set(seen.map((entry) => JSON.stringify(entry)))).toEqual(
    new Set([JSON.stringify([true, "report.bin", "application/pdf"])])
  );
});

test("a keyed upload sends contentType exactly as given", async () => {
  const contentType = "multipart/mixed; boundary=AbC";
  const sent: (string | undefined)[] = [];

  const client = createFilesClient({
    endpoint: ENDPOINT,
    transport: (req) => {
      sent.push(req.headers?.["content-type"]);

      return Promise.resolve({
        status: 200,
        text: JSON.stringify({
          file: { contentType, key: "k", name: "k", size: 1 },
        }),
      });
    },
  });

  for (const body of ["x", new Blob(["x"]), new Uint8Array([1])]) {
    // oxlint-disable-next-line no-await-in-loop -- one upload at a time
    await client.upload("k", body, { contentType });
  }

  expect(sent).toEqual([contentType, contentType, contentType]);
});

test("bulk delete, exists and head send the client's concurrency", async () => {
  const bodies: { concurrency?: number; op: string }[] = [];

  const fetchImpl = ((_url: string, init?: RequestInit) => {
    bodies.push(JSON.parse(String(init?.body)));

    return Promise.resolve(
      Response.json({ existing: [], missing: [], results: [] })
    );
  }) as typeof fetch;

  const configured = createFilesClient({
    concurrency: 2,
    endpoint: ENDPOINT,
    fetchImpl,
  });

  await configured.delete(["a"]);
  await configured.exists(["a"]);
  await configured.head(["a"]);
  await configured.head(["a"], { concurrency: 3 });
  await createFilesClient({ endpoint: ENDPOINT, fetchImpl }).head(["a"]);

  expect(bodies.map(({ concurrency, op }) => [op, concurrency])).toEqual([
    ["delete-many", 2],
    ["exists-many", 2],
    ["head-many", 2],
    ["head-many", 3],
    ["head-many", 4],
  ]);
});
