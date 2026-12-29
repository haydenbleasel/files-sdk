// oxlint-disable unicorn/consistent-function-scoping, max-classes-per-file, class-methods-use-this -- in-test fetch/transport stubs and XHR mock classes.
import { afterEach, describe, expect, test } from "bun:test";

import { decodeDownload } from "../src/client/download-decode.js";
import { createFilesClient } from "../src/client/index.js";
import type { FileUploadState } from "../src/client/progress.js";
import { fileName, initialState } from "../src/client/progress.js";
import type { SendRequest, Transport } from "../src/client/transport.js";
import { fetchTransport, xhrTransport } from "../src/client/transport.js";
import type { NativeFileRef } from "../src/client/types.js";
import { isNativeFileRef } from "../src/client/types.js";
import { FilesError } from "../src/internal/errors.js";

const ENDPOINT = "https://app.test/api/files";

const fetchReturning = (response: () => Response): typeof fetch =>
  (() => Promise.resolve(response())) as unknown as typeof fetch;

const okStub = fetchReturning(() => new Response("{}", { status: 200 }));

describe("client error mapping", () => {
  const cases: [string, number, string][] = [
    ["NotFound", 404, "NotFound"],
    ["Conflict", 409, "Conflict"],
    ["ReadOnly", 403, "ReadOnly"],
    ["Unauthorized", 401, "Unauthorized"],
    ["Forbidden", 403, "Unauthorized"],
    ["Validation", 422, "Invalid"],
    ["Unsupported", 422, "Unsupported"],
    ["Mystery", 500, "Provider"],
  ];

  for (const [wire, status, mapped] of cases) {
    test(`${wire} → ${mapped}`, async () => {
      const client = createFilesClient({
        endpoint: ENDPOINT,
        fetchImpl: fetchReturning(() =>
          Response.json({ error: { code: wire, message: wire } }, { status })
        ),
      });

      await expect(client.exists("k")).rejects.toMatchObject({ code: mapped });
    });
  }

  test("non-JSON error body falls back to Provider", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => new Response("boom", { status: 500 })),
    });

    await expect(client.exists("k")).rejects.toMatchObject({
      code: "Provider",
    });
  });
});

describe("call failures normalize to FilesError", () => {
  const throwing = (cause: unknown): typeof fetch =>
    (() => Promise.reject(cause)) as unknown as typeof fetch;

  test("a network failure on a JSON verb or download is a Provider FilesError", async () => {
    const network = new TypeError("Failed to fetch");

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: throwing(network),
    });

    const head = await client.head("a.txt").catch((error: unknown) => error);
    expect(head).toBeInstanceOf(FilesError);
    expect(head).toMatchObject({
      aborted: false,
      cause: network,
      code: "Provider",
      message: "Failed to fetch",
    });

    const download = await client
      .download("a.txt")
      .catch((error: unknown) => error);

    expect(download).toBeInstanceOf(FilesError);
    expect(download).toMatchObject({ cause: network, code: "Provider" });
  });

  test("a cancelled call rejects with an aborted FilesError", async () => {
    const controller = new AbortController();
    const reason = new Error("user cancelled");
    controller.abort(reason);

    // Real fetch rejects with the signal's reason once it has aborted.
    const fetchImpl = ((_input: unknown, init?: RequestInit) =>
      Promise.reject(init?.signal?.reason)) as unknown as typeof fetch;

    const client = createFilesClient({ endpoint: ENDPOINT, fetchImpl });

    for (const call of [
      () => client.list({ signal: controller.signal }),
      () => client.download("k", { signal: controller.signal }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      const failure = await call().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FilesError);
      expect(failure).toMatchObject({ aborted: true, cause: reason });
    }

    // An `AbortError` with no signal of ours (a fetch wrapper's own timeout,
    // say) still reads as an abort.
    const domAbort = new DOMException(
      "The operation was aborted.",
      "AbortError"
    );

    const wrapped = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: throwing(domAbort),
    });

    await expect(wrapped.exists("k")).rejects.toMatchObject({
      aborted: true,
      cause: domAbort,
    });
  });

  test("a 2xx body that isn't JSON is a Provider FilesError", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(
        () => new Response("<!doctype html><html></html>", { status: 200 })
      ),
    });

    const failure = await client.head("k").catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(FilesError);
    expect(failure).toMatchObject({
      code: "Provider",
      message: "gateway answered 200 with a body that isn't JSON",
    });

    // The through-endpoint upload holds its 2xx body to the same rule.
    const upload = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () => Promise.resolve({ status: 200, text: "ok" }),
    });

    await expect(upload.upload("k", "x")).rejects.toMatchObject({
      code: "Provider",
      message: "gateway answered 200 with a body that isn't JSON",
    });
  });

  test("a body read cancelled mid-way stays an abort", async () => {
    const controller = new AbortController();
    const res = new Response("{}", { status: 200 });
    Object.defineProperty(res, "json", {
      value: () => {
        controller.abort(new Error("stop"));

        return Promise.reject(controller.signal.reason);
      },
    });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => res),
    });

    await expect(
      client.list({ signal: controller.signal })
    ).rejects.toMatchObject({
      aborted: true,
      message: "Operation aborted: stop",
    });
  });

  test("a custom transport's raw failure is normalized for keyed and keyless uploads", async () => {
    const raw = new TypeError("Load failed");
    const transport: Transport = () => Promise.reject(raw);

    const presign = ((_input: unknown, init?: RequestInit) => {
      const { op } = JSON.parse(String(init?.body));

      return Promise.resolve(
        Response.json(
          op === "presign"
            ? {
                uploads: [
                  { id: "t", key: "k", target: { method: "PUT", url: "u" } },
                ],
              }
            : { files: [] }
        )
      );
    }) as unknown as typeof fetch;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presign,
      transport,
    });

    for (const call of [
      () => client.upload("k", "x"),
      () => client.upload(new Blob(["x"])),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      const failure = await call().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FilesError);
      expect(failure).toMatchObject({ cause: raw, code: "Provider" });
    }
  });

  test("fetchTransport settles a network failure or abort like the XHR transport", async () => {
    const network = new TypeError("Failed to fetch");
    await expect(
      fetchTransport(throwing(network))({
        body: new Blob(["x"]),
        method: "PUT",
        url: "u",
      })
    ).rejects.toMatchObject({
      cause: network,
      code: "Provider",
      message: "network error during upload",
    });
    const controller = new AbortController();
    controller.abort(new Error("stop"));

    const aborted = await fetchTransport(
      throwing(new DOMException("aborted", "AbortError"))
    )({
      body: new Blob(["x"]),
      method: "PUT",
      signal: controller.signal,
      url: "u",
    }).catch((error: unknown) => error);

    expect(aborted).toBeInstanceOf(FilesError);
    expect(aborted).toMatchObject({ aborted: true });
  });
});

describe("non-envelope failure bodies", () => {
  const uploadFailing = (status: number, text: string) =>
    createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () => Promise.resolve({ status, text }),
    }).upload("k.txt", "x");

  test("a string `error` field is not the gateway envelope", async () => {
    // A Supabase/auth-layer body: `error` is a string, not `{ code }`.
    await expect(
      uploadFailing(
        400,
        JSON.stringify({
          error: "InvalidJWT",
          message: "jwt expired",
          statusCode: "400",
        })
      )
    ).rejects.toMatchObject({
      code: "Provider",
      message: "upload failed (400): InvalidJWT: jwt expired",
    });
  });

  test("statuses map to codes and the body's reason rides the message", async () => {
    const cases: [number, string, string, string][] = [
      [401, '{"message":"jwt expired"}', "Unauthorized", ": jwt expired"],
      [403, '{"error":{"message":"denied"}}', "Unauthorized", ": denied"],
      [404, "", "NotFound", ""],
      [409, "busy", "Conflict", ": busy"],
      [412, '"precondition failed"', "Conflict", ": precondition failed"],
      // GCS's JSON error: a numeric `code` is not the envelope either.
      [
        404,
        '{"error":{"code":404,"message":"No such object"}}',
        "NotFound",
        ": No such object",
      ],
      // Markup (an HTML page, S3's XML) is left out of the message.
      [500, "<html><body>Bad gateway</body></html>", "Provider", ""],
      [502, "[1,2]", "Provider", ""],
    ];

    for (const [status, text, code, detail] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      await expect(uploadFailing(status, text)).rejects.toMatchObject({
        code,
        message: `upload failed (${status})${detail}`,
      });
    }
  });

  test("a long reason is collapsed and truncated", async () => {
    const failure = await uploadFailing(
      500,
      `too\n\n   ${"x".repeat(400)}`
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(FilesError);
    const { message } = failure as FilesError;
    expect(message.startsWith("upload failed (500): too x")).toBe(true);
    expect(message.endsWith("…")).toBe(true);
    expect(message.length).toBeLessThan(260);
  });

  test("a 401 from auth middleware on a JSON verb is Unauthorized", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(
        () => new Response("Unauthorized", { status: 401 })
      ),
    });

    await expect(client.list()).rejects.toMatchObject({
      code: "Unauthorized",
      message: "gateway responded 401: Unauthorized",
    });
  });

  test("an unreadable failure body is classified by status alone", async () => {
    const res = new Response("x", { status: 403 });
    Object.defineProperty(res, "text", {
      value: () => Promise.reject(new Error("body stream already read")),
    });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => res),
    });

    await expect(client.head("k")).rejects.toMatchObject({
      code: "Unauthorized",
      message: "gateway responded 403",
    });
  });

  test("an envelope without a string message falls back to its code", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() =>
        Response.json({ error: { code: "Conflict" } }, { status: 409 })
      ),
    });

    await expect(client.copy("a", "b")).rejects.toMatchObject({
      aborted: false,
      code: "Conflict",
      message: "Conflict",
      timedOut: false,
    });
  });
});

describe("upload content types", () => {
  const capture = () => {
    const sent: SendRequest[] = [];

    const transport: Transport = (req) => {
      sent.push(req);
      const key = new URL(req.url).searchParams.get("key");

      return Promise.resolve({
        status: 200,
        text: JSON.stringify({ file: { contentType: "x", key, size: 1 } }),
      });
    };

    return { sent, transport };
  };

  test("a global Content-Type header never overrides a keyed upload's type", async () => {
    const { sent, transport } = capture();
    const posts: Headers[] = [];

    const fetchImpl = ((_input: unknown, init?: RequestInit) => {
      posts.push(new Headers(init?.headers));

      return Promise.resolve(Response.json({ exists: true }));
    }) as unknown as typeof fetch;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl,
      headers: {
        Authorization: "Bearer t",
        "Content-Type": "application/json",
      },
      transport,
    });

    await client.upload(
      "pic.png",
      new Blob([new Uint8Array([1, 2, 3])], { type: "image/png" })
    );
    await client.upload("doc.pdf", new Uint8Array([1]), {
      contentType: "application/pdf",
    });
    expect(sent.map((req) => req.headers?.["content-type"])).toEqual([
      "image/png",
      "application/pdf",
    ]);
    // The other headers still ride along.
    expect(sent[0]?.headers?.authorization).toBe("Bearer t");

    // JSON verbs always label their JSON body, whatever the global says.
    const relabel = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl,
      headers: { "content-type": "text/plain" },
    });

    await relabel.exists("k");
    expect(posts.at(-1)?.get("content-type")).toBe("application/json");
  });

  test("a string body defaults to text/plain like the SDK", async () => {
    const { sent, transport } = capture();
    const states: FileUploadState[] = [];

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport,
    });

    await client.upload("notes.txt", "hello", {
      onProgress: (_agg, perFile) => {
        states.push(...perFile);
      },
    });
    await client.upload("data.json", "{}", { contentType: "application/json" });
    await client.upload([{ body: "a", key: "bulk.txt" }]);
    expect(sent.map((req) => req.headers?.["content-type"])).toEqual([
      "text/plain; charset=utf-8",
      // An explicit type still wins (Bun's Blob appends a charset to it).
      expect.stringMatching(/^application\/json/u),
      "text/plain; charset=utf-8",
    ]);
    expect(states[0]?.type).toBe("text/plain; charset=utf-8");
  });
});

describe("upload edge paths", () => {
  const presignFetch = (uploads: unknown, complete?: unknown): typeof fetch =>
    ((_input: unknown, init?: RequestInit) => {
      const { op } = JSON.parse(String(init?.body));
      const body = op === "presign" ? { uploads } : (complete ?? { files: [] });

      return Promise.resolve(Response.json(body, { status: 200 }));
    }) as unknown as typeof fetch;

  test("sendToTarget throws on a non-2xx storage response", async () => {
    const transport: Transport = () =>
      Promise.resolve({ status: 500, text: "" });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignFetch([
        { id: "t", key: "k", target: { method: "PUT", url: "https://s/up" } },
      ]),
      transport,
    });

    await expect(client.upload(new Blob(["x"]))).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("the gateway proxy's error envelope keeps its code", async () => {
    const transport: Transport = () =>
      Promise.resolve({
        status: 409,
        text: JSON.stringify({
          error: { code: "Conflict", message: "upload was already completed" },
        }),
      });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignFetch([
        {
          id: "t",
          key: "k",
          target: { method: "PUT", url: `${ENDPOINT}?op=proxy&token=t` },
        },
      ]),
      transport,
    });

    await expect(client.upload(new Blob(["x"]))).rejects.toMatchObject({
      code: "Conflict",
      message: "upload was already completed",
    });
  });

  test("empty presign result throws", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignFetch([]),
      transport: () => Promise.resolve({ status: 200, text: "" }),
    });

    await expect(client.upload(new Blob(["x"]))).rejects.toThrow(
      /no upload target/u
    );
  });

  test("complete error surfaces", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignFetch(
        [{ id: "t", key: "k", target: { method: "PUT", url: "https://s/up" } }],
        {
          errors: [
            {
              error: {
                aborted: false,
                code: "Provider",
                message: "boom",
                timedOut: false,
              },
              key: "k",
            },
          ],
          files: [],
        }
      ),
      transport: () => Promise.resolve({ status: 200, text: "" }),
    });

    await expect(client.upload(new Blob(["x"]))).rejects.toMatchObject({
      message: "boom",
    });
  });

  test("explicit upload surfaces a gateway error", async () => {
    const transport: Transport = () =>
      Promise.resolve({
        status: 403,
        text: JSON.stringify({
          error: { code: "Unauthorized", message: "no" },
        }),
      });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport,
    });

    await expect(client.upload("k", "body")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("explicit upload non-JSON failure → Provider", async () => {
    const transport: Transport = () =>
      Promise.resolve({ status: 500, text: "oops" });

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport,
    });

    await expect(client.upload("k", new ArrayBuffer(2))).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("uploadMany collects per-item failures", async () => {
    const transport: Transport = (req) =>
      Promise.resolve(
        req.url.includes("bad")
          ? { status: 500, text: "" }
          : {
              status: 200,
              text: JSON.stringify({
                file: { contentType: "x", key: "good", size: 1 },
              }),
            }
      );

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport,
    });

    const result = await client.upload([
      { body: "1", key: "good" },
      { body: "2", key: "bad" },
    ]);

    expect(result.results).toHaveLength(1);
    expect(result.errors?.[0]?.key).toBe("bad");
  });
});

describe("upload state lifecycle", () => {
  const presignOk = (): typeof fetch =>
    ((_input: unknown, init?: RequestInit) => {
      const { op } = JSON.parse(String(init?.body));

      const body =
        op === "presign"
          ? {
              uploads: [
                {
                  id: "t",
                  key: "minted.bin",
                  target: { method: "PUT", url: "https://s/up" },
                },
              ],
            }
          : { files: [{ contentType: "x/y", key: "minted.bin", size: 3 }] };

      return Promise.resolve(Response.json(body, { status: 200 }));
    }) as unknown as typeof fetch;

  const endpointOk: Transport = (req) => {
    req.onProgress?.(1, 3);
    const key = new URL(req.url).searchParams.get("key");

    return Promise.resolve({
      status: 200,
      text: JSON.stringify({ file: { contentType: "x", key, size: 3 } }),
    });
  };

  const snapshots = () => {
    const seen: FileUploadState[][] = [];

    return {
      onProgress: (_agg: unknown, perFile: readonly FileUploadState[]) => {
        seen.push(perFile.map((state) => ({ ...state })));
      },
      seen,
    };
  };

  test("keyless success reports uploading → success, one object throughout", async () => {
    const identities = new Set<FileUploadState>();
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignOk(),
      transport: (req) => {
        req.onProgress?.(3, 3);

        return Promise.resolve({ status: 200, text: "" });
      },
    });

    await client.upload(new Blob(["abc"]), {
      onProgress: (agg, perFile) => {
        for (const state of perFile) {
          identities.add(state);
        }

        onProgress(agg, perFile);
      },
    });
    expect(identities.size).toBe(1);
    expect(seen[0]?.[0]?.status).toBe("uploading");
    const last = seen.at(-1)?.[0];
    expect(last?.status).toBe("success");
    expect(last?.key).toBe("minted.bin");
    expect(last?.progress).toBe(1);
  });

  test("keyless failure reports error with the FilesError", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignOk(),
      transport: () => Promise.resolve({ status: 500, text: "" }),
    });

    await expect(
      client.upload(new Blob(["abc"]), { onProgress })
    ).rejects.toBeDefined();
    const last = seen.at(-1)?.[0];
    expect(last?.status).toBe("error");
    expect(last?.error?.code).toBe("Provider");
  });

  test("a presign failure still settles the state", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() =>
        Response.json(
          { error: { code: "Forbidden", message: "no" } },
          { status: 403 }
        )
      ),
    });

    await expect(
      client.upload(new Blob(["abc"]), { onProgress })
    ).rejects.toMatchObject({ code: "Unauthorized" });
    expect(seen.at(-1)?.[0]?.status).toBe("error");
  });

  test("an aborted keyless upload reports aborted", async () => {
    const controller = new AbortController();
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignOk(),
      transport: () => {
        controller.abort(new Error("user cancelled"));

        return Promise.reject(new Error("user cancelled"));
      },
    });

    await expect(
      client.upload(new Blob(["abc"]), {
        onProgress,
        signal: controller.signal,
      })
    ).rejects.toThrow(/user cancelled/u);
    expect(seen.at(-1)?.[0]?.status).toBe("aborted");
  });

  test("a DOMException AbortError is recognised as an abort", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () =>
        Promise.reject(
          new DOMException("The operation was aborted.", "AbortError")
        ),
    });

    await expect(
      client.upload("k", "abc", { onProgress })
    ).rejects.toBeDefined();
    expect(seen.at(-1)?.[0]?.status).toBe("aborted");
  });

  test("keyed success settles to success (and reports without byte events)", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: endpointOk,
    });

    await client.upload("k", "abc", { onProgress });
    expect(seen.map((batch) => batch[0]?.status)).toEqual([
      "uploading",
      "uploading",
      "success",
    ]);
    expect(seen.at(-1)?.[0]?.progress).toBe(1);
  });

  test("keyed failure settles to error", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () => Promise.resolve({ status: 500, text: "" }),
    });

    await expect(
      client.upload("k", "abc", { onProgress })
    ).rejects.toBeDefined();
    expect(seen.at(-1)?.[0]?.status).toBe("error");
    expect(seen.at(-1)?.[0]?.error).toBeDefined();
  });

  test("bulk upload reports one state per item and settles each", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: (req) =>
        req.url.includes("bad")
          ? Promise.resolve({ status: 500, text: "" })
          : endpointOk(req),
    });

    const result = await client.upload(
      [
        { body: "abc", key: "good" },
        { body: "abc", key: "bad" },
      ],
      { concurrency: 1, onProgress }
    );

    expect(result.errors).toHaveLength(1);
    const last = seen.at(-1);
    expect(last?.map((state) => state.key)).toEqual(["good", "bad"]);
    expect(last?.map((state) => state.status)).toEqual(["success", "error"]);
  });

  test("stopOnError settles never-started items as aborted", async () => {
    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () => Promise.resolve({ status: 500, text: "" }),
    });

    const result = await client.upload(
      [
        { body: "a", key: "one" },
        { body: "b", key: "two" },
      ],
      { onProgress, stopOnError: true }
    );

    // Like the SDK: the partial result, not a rejection.
    expect(result.results).toEqual([]);
    expect(result.errors?.map((e) => e.key)).toEqual(["one"]);
    const last = seen.at(-1);
    expect(last?.map((state) => state.status)).toEqual(["error", "aborted"]);
    expect(last?.[1]?.error?.aborted).toBe(true);
    expect(last?.[1]?.error?.cause).toBe(result.errors?.[0]?.error);
  });

  test.each([
    [
      "throws",
      () => {
        throw new Error("bad progress bar");
      },
    ],
    [
      "rejects",
      async () => {
        await Bun.sleep(0);
        throw new Error("bad progress bar");
      },
    ],
  ])("an onProgress that %s stays out of the upload", async (_how, fail) => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: presignOk(),
      transport: endpointOk,
    });

    const opts = { onProgress: fail };
    const keyless = await client.upload(new Blob(["abc"]), opts);
    const keyed = await client.upload("k", "abc", opts);
    const bulk = await client.upload([{ body: "abc", key: "b" }], opts);

    // An unhandled rejection here would fail the test.
    await Bun.sleep(2);
    expect(keyless.key).toBe("minted.bin");
    expect(keyed.key).toBe("k");
    expect(bulk.results.map((file) => file.key)).toEqual(["b"]);
    expect(bulk.errors).toBeUndefined();
  });

  test("stopOnError with nothing left pending resolves without a sweep report", async () => {
    let reports = 0;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: () => Promise.resolve({ status: 500, text: "" }),
    });

    const result = await client.upload([{ body: "a", key: "one" }], {
      onProgress: () => {
        reports += 1;
      },
      stopOnError: true,
    });

    expect(result.errors).toHaveLength(1);
    // uploading + error only — no extra "aborted" sweep.
    expect(reports).toBe(2);
  });

  test("stopOnError runs items one at a time and leaves none running after it resolves", async () => {
    const started: string[] = [];
    const finished: string[] = [];

    const transport: Transport = async (req) => {
      const key = new URL(req.url).searchParams.get("key") ?? "";
      started.push(key);
      await Bun.sleep(key === "bad" ? 1 : 5);
      finished.push(key);

      return key === "bad"
        ? {
            status: 500,
            text: JSON.stringify({
              error: { code: "Provider", message: "boom" },
            }),
          }
        : {
            status: 200,
            text: JSON.stringify({ file: { contentType: "x", key, size: 1 } }),
          };
    };

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport,
    });

    const result = await client.upload(
      [
        { body: "a", key: "first" },
        { body: "b", key: "bad" },
        { body: "c", key: "never" },
      ],
      // `concurrency` is ignored under stopOnError, as in the SDK.
      { concurrency: 8, stopOnError: true }
    );

    expect(result.results.map((r) => r.key)).toEqual(["first"]);
    expect(result.errors?.map((e) => [e.key, e.error.message])).toEqual([
      ["bad", "boom"],
    ]);
    await Bun.sleep(20);
    // Nothing started after the failure, and nothing landed after the call.
    expect(started).toEqual(["first", "bad"]);
    expect(finished).toEqual(["first", "bad"]);
  });

  test("bulk download with stopOnError resolves the partial result in input order", async () => {
    const requested: string[] = [];

    const fetchImpl = ((input: RequestInfo | URL) => {
      const key = new URL(String(input)).searchParams.get("key") ?? "";
      requested.push(key);

      return Promise.resolve(
        key === "missing"
          ? Response.json(
              { error: { code: "NotFound", message: "gone" } },
              { status: 404 }
            )
          : new Response(key, { status: 200 })
      );
    }) as typeof fetch;

    const client = createFilesClient({ endpoint: ENDPOINT, fetchImpl });

    const result = await client.download(["a", "missing", "c"], {
      stopOnError: true,
    });

    expect(result.results.map((f) => f.key)).toEqual(["a"]);
    expect(result.errors?.map((e) => [e.key, e.error.code])).toEqual([
      ["missing", "NotFound"],
    ]);
    expect(requested).toEqual(["a", "missing"]);
    // Without stopOnError every key runs and a clean batch omits `errors`.
    const all = await client.download(["a", "c"]);
    expect(all).toEqual({ results: [expect.anything(), expect.anything()] });
  });

  test("keyless upload honours opts.contentType over the file's type", async () => {
    const presigned: unknown[] = [];

    const fetchImpl = ((_input: unknown, init?: RequestInit) => {
      const payload = JSON.parse(String(init?.body));

      if (payload.op === "presign") {
        presigned.push(...payload.files);
      }

      return presignOk()(_input as RequestInfo, init);
    }) as unknown as typeof fetch;

    const { onProgress, seen } = snapshots();

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl,
      transport: () => Promise.resolve({ status: 200, text: "" }),
    });

    await client.upload(new Blob(["abc"], { type: "text/plain" }), {
      contentType: "text/markdown",
      onProgress,
    });
    expect(presigned).toEqual([
      { name: "blob", size: 3, type: "text/markdown" },
    ]);
    expect(seen[0]?.[0]?.type).toBe("text/markdown");
  });
});

describe("ranged download", () => {
  test("rejects a 200 answer to a ranged request", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => new Response("whole", { status: 200 })),
    });

    await expect(
      client.download("k", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
  });

  test("accepts a 206 slice", async () => {
    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => new Response("wh", { status: 206 })),
    });

    const file = await client.download("k", { range: { end: 1, start: 0 } });
    expect(await file.text()).toBe("wh");
  });
});

describe("download edge paths", () => {
  test("a redirected download that fails at storage keeps its status's code", async () => {
    // The gateway 302s to a signed URL; the storage host answers with its own
    // (non-envelope) error body.
    const fromStorage = (status: number): Response => {
      const res = new Response("<Error><Code>NoSuchKey</Code></Error>", {
        status,
      });

      Object.defineProperty(res, "redirected", { value: true });

      return res;
    };

    for (const [status, code] of [
      [404, "NotFound"],
      [403, "Unauthorized"],
      [500, "Provider"],
    ] as const) {
      const client = createFilesClient({
        endpoint: ENDPOINT,
        fetchImpl: fetchReturning(() => fromStorage(status)),
      });

      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      await expect(client.download("missing.txt")).rejects.toMatchObject({
        code,
        message: `storage responded ${status}`,
      });
    }

    // A bare 416 — an older gateway, or the storage host — is the caller's
    // bad range, not a backend failure.
    for (const redirected of [false, true]) {
      const res = new Response(null, { status: 416 });
      Object.defineProperty(res, "redirected", { value: redirected });

      const client = createFilesClient({
        endpoint: ENDPOINT,
        fetchImpl: fetchReturning(() => res),
      });

      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      await expect(
        client.download("k", { range: { end: 9, start: 5 } })
      ).rejects.toMatchObject({
        code: "Invalid",
        message: "range not satisfiable",
      });
    }

    // A non-envelope failure from in front of the gateway (auth middleware, a
    // proxy) is classified by its status too, with its reason appended.
    const direct = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: fetchReturning(() => new Response("nope", { status: 404 })),
    });

    await expect(direct.download("k")).rejects.toMatchObject({
      code: "NotFound",
      message: "gateway responded 404: nope",
    });
  });

  test("downloadMany collects per-key failures", async () => {
    const fetchImpl = fetchReturning(
      () => new Response("data", { status: 200 })
    );

    const failing = ((input: RequestInfo | URL) =>
      Promise.resolve(
        String(input).includes("missing")
          ? Response.json(
              { error: { code: "NotFound", message: "x" } },
              { status: 404 }
            )
          : new Response("data", {
              headers: { "content-length": "4", "content-type": "text/plain" },
              status: 200,
            })
      )) as unknown as typeof fetch;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: failing,
    });

    const result = await client.download(["ok", "missing"]);
    expect(result.results).toHaveLength(1);
    expect(result.errors?.[0]?.key).toBe("missing");
    expect(fetchImpl).toBeDefined();
  });

  test("decodeDownload tolerates a malformed meta header", () => {
    const res = new Response("bytes", {
      headers: { "content-length": "5", "x-files-meta": "@@@not-base64" },
    });

    const file = decodeDownload(res, "fallback-key");
    expect(file.key).toBe("fallback-key");
    expect(file.size).toBe(5);
  });

  test("decodeDownload takes the stored etag from the meta header over the quoted ETag", () => {
    const meta = btoa(JSON.stringify({ etag: "abc123", key: "k" }));

    const proxied = decodeDownload(
      new Response("bytes", {
        headers: { etag: '"abc123"', "x-files-meta": meta },
      }),
      "k"
    );

    expect(proxied.etag).toBe("abc123");

    // A redirected download (no meta header) keeps the storage ETag.
    const redirected = decodeDownload(
      new Response("bytes", { headers: { etag: '"from-storage"' } }),
      "k"
    );

    expect(redirected.etag).toBe('"from-storage"');
    const none = decodeDownload(new Response("bytes"), "k");
    expect(none.etag).toBeUndefined();
  });

  test("decodeDownload takes the size from the meta header on a full download", () => {
    const meta = (fields: Record<string, number>) =>
      btoa(JSON.stringify({ key: "k", ...fields }));

    // Compression middleware dropped Content-Length: the gateway's size stands.
    const compressed = decodeDownload(
      new Response("bytes", {
        headers: { "x-files-meta": meta({ size: 12 }) },
      }),
      "k"
    );

    expect(compressed.size).toBe(12);

    // ...and wins over a rewritten (compressed) Content-Length.
    const rewritten = decodeDownload(
      new Response("bytes", {
        headers: { "content-length": "5", "x-files-meta": meta({ size: 12 }) },
      }),
      "k"
    );

    expect(rewritten.size).toBe(12);

    // A 206 is a slice: its size is its own, not the object's.
    const slice = decodeDownload(
      new Response("by", {
        headers: { "content-length": "2", "x-files-meta": meta({ size: 12 }) },
        status: 206,
      }),
      "k"
    );

    expect(slice.size).toBe(2);

    // Sent chunked, it has no Content-Length, and the range says how long it is.
    const chunked = decodeDownload(
      new Response("by", {
        headers: {
          "content-range": "bytes 3-4/12",
          "x-files-meta": meta({ size: 12 }),
        },
        status: 206,
      }),
      "k"
    );

    expect(chunked.size).toBe(2);

    // A garbled size or length is ignored rather than becoming NaN.
    const garbled = decodeDownload(
      new Response("bytes", {
        headers: {
          "content-length": "abc",
          "x-files-meta": meta({ size: -1 }),
        },
      }),
      "k"
    );

    expect(garbled.size).toBe(0);
  });

  test("decodeDownload falls back to Last-Modified on a redirected download", () => {
    const at = Date.UTC(2026, 9, 1, 12, 0, 0);

    const redirected = decodeDownload(
      new Response("bytes", {
        headers: { "last-modified": new Date(at).toUTCString() },
      }),
      "k"
    );

    expect(redirected.lastModified).toBe(at);

    // The meta header's value wins when present.
    const proxied = decodeDownload(
      new Response("bytes", {
        headers: {
          "last-modified": new Date(at).toUTCString(),
          "x-files-meta": btoa(JSON.stringify({ key: "k", lastModified: 5 })),
        },
      }),
      "k"
    );

    expect(proxied.lastModified).toBe(5);

    const invalid = decodeDownload(
      new Response("bytes", { headers: { "last-modified": "not a date" } }),
      "k"
    );

    expect(invalid.lastModified).toBeUndefined();
    expect(decodeDownload(new Response("x"), "k").lastModified).toBeUndefined();
  });

  test("decodeDownload buffers via arrayBuffer when Response.body is missing", async () => {
    // React Native's fetch never exposes `Response.body`.
    const data = new TextEncoder().encode("hello");

    const res = {
      arrayBuffer: () => Promise.resolve(data.buffer),
      body: null,
      headers: new Headers({
        "content-length": "5",
        "content-type": "text/plain",
      }),
    } as unknown as Response;

    const file = decodeDownload(res, "k");
    expect(file.size).toBe(5);
    expect(await file.text()).toBe("hello");
  });

  test("decodeDownload hands blob() the Response's native Blob on RN", async () => {
    // React Native: no `Response.body`, and Blob rejects byte parts — blob()
    // must consume `Response.blob()` instead of constructing from bytes.
    const RealBlob = globalThis.Blob;
    globalThis.Blob = class extends RealBlob {
      constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
        if (
          parts?.some((p) => p instanceof ArrayBuffer || ArrayBuffer.isView(p))
        ) {
          throw new Error(
            "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported"
          );
        }

        super(parts, opts);
      }
    };

    try {
      const native = new RealBlob(["hello"], { type: "text/plain" });

      const res = {
        arrayBuffer: () => Promise.reject(new Error("already consumed")),
        blob: () => Promise.resolve(native),
        body: null,
        headers: new Headers({
          "content-length": "5",
          "content-type": "text/plain",
        }),
      } as unknown as Response;

      const file = decodeDownload(res, "k");
      expect(await file.blob()).toBe(native);
      // Byte accessors afterwards read back through the Blob, not the Response.
      expect(await file.text()).toBe("hello");
    } finally {
      globalThis.Blob = RealBlob;
    }
  });
});

describe("react-native fallbacks", () => {
  const RealBlob = globalThis.Blob;
  afterEach(() => {
    globalThis.Blob = RealBlob;
  });

  // Mimic React Native's Blob, which rejects ArrayBuffer/TypedArray parts.
  const installByteRejectingBlob = () => {
    globalThis.Blob = class extends RealBlob {
      constructor(parts?: BlobPart[], opts?: BlobPropertyBag) {
        if (
          parts?.some((p) => p instanceof ArrayBuffer || ArrayBuffer.isView(p))
        ) {
          throw new Error(
            "Creating blobs from 'ArrayBuffer' and 'ArrayBufferView' are not supported"
          );
        }

        super(parts, opts);
      }
    };
  };

  const captureTransport =
    (onSend: (req: SendRequest) => void, size: number): Transport =>
    (req) => {
      onSend(req);
      req.onProgress?.(size, size);

      return Promise.resolve({
        status: 200,
        text: JSON.stringify({
          file: { contentType: "application/octet-stream", key: "k", size },
        }),
      });
    };

  test("byte upload falls back to raw bytes when Blob rejects buffer parts", async () => {
    installByteRejectingBlob();
    let sent: SendRequest | undefined;
    const states: FileUploadState[] = [];

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: captureTransport((req) => {
        sent = req;
      }, 3),
    });

    const out = await client.upload("k", new Uint8Array([1, 2, 3]), {
      contentType: "application/x-thing",
      onProgress: (_agg, perFile) => states.push(...perFile),
    });

    expect(out.key).toBe("k");
    expect(sent?.body).toBeInstanceOf(Uint8Array);
    expect(sent?.headers?.["content-type"]).toBe("application/x-thing");
    expect(states[0]?.size).toBe(3);
    expect(states[0]?.name).toBe("blob");
    expect(states[0]?.progress).toBe(1);
  });

  test("byte fallback without contentType defaults the header", async () => {
    installByteRejectingBlob();
    let sent: SendRequest | undefined;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: okStub,
      transport: captureTransport((req) => {
        sent = req;
      }, 2),
    });

    await client.upload("k", new ArrayBuffer(2));
    expect(sent?.body).toBeInstanceOf(Uint8Array);
    expect(sent?.headers?.["content-type"]).toBe("application/octet-stream");
  });

  test("fetchTransport reports byte-body size", async () => {
    const totals: number[] = [];

    const transport = fetchTransport(
      fetchReturning(() => new Response("{}", { status: 200 }))
    );

    await transport({
      body: new Uint8Array(4),
      method: "PUT",
      onProgress: (_loaded, total) => totals.push(total),
      url: "https://s/up",
    });
    expect(totals).toEqual([4, 4]);
  });

  test("presigned POST wraps a raw-byte body into a Blob form part", async () => {
    let sentBody: FormData | undefined;

    const Capture = class {
      private readonly handlers: Record<string, (() => void)[]> = {};
      upload = { addEventListener: () => {} };
      status = 204;
      responseText = "";
      open() {
        /* noop */
      }
      setRequestHeader() {
        /* noop */
      }
      addEventListener(type: string, handler: () => void) {
        (this.handlers[type] ??= []).push(handler);
      }
      send(body?: unknown) {
        sentBody = body as FormData;

        for (const handler of this.handlers.load ?? []) {
          handler();
        }
      }
      abort() {
        /* noop */
      }
    };

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Capture;

    try {
      const result = await xhrTransport({
        body: new Uint8Array([7]),
        fields: { key: "k" },
        method: "POST",
        url: "https://s/up",
      });

      expect(result.status).toBe(204);
      expect(sentBody?.get("file")).toBeInstanceOf(Blob);
      expect(sentBody?.get("key")).toBe("k");
    } finally {
      // @ts-expect-error -- cleanup
      delete globalThis.XMLHttpRequest;
    }
  });
});

describe("xhrTransport failure + abort", () => {
  afterEach(() => {
    // @ts-expect-error -- cleanup
    delete globalThis.XMLHttpRequest;
  });

  const baseXhr = () =>
    class {
      private readonly listeners: Record<string, (() => void)[]> = {};
      upload = { addEventListener: () => {} };
      status = 200;
      responseText = "{}";
      open() {
        /* noop */
      }
      setRequestHeader() {
        /* noop */
      }
      addEventListener(type: string, handler: () => void) {
        (this.listeners[type] ??= []).push(handler);
      }
      dispatch(type: string) {
        for (const handler of this.listeners[type] ?? []) {
          handler();
        }
      }
      abort() {
        this.dispatch("abort");
      }
      send() {
        /* overridden */
      }
    };

  test("rejects on a network error", async () => {
    const Err = class extends baseXhr() {
      override send() {
        this.dispatch("error");
      }
    };

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Err;
    await expect(
      xhrTransport({ body: new Blob(["x"]), method: "PUT", url: "u" })
    ).rejects.toMatchObject({ code: "Provider" });
  });

  test("aborts when a live signal fires", async () => {
    const Pending = class extends baseXhr() {
      override send() {
        /* never resolves on its own */
      }
    };

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Pending;
    const controller = new AbortController();

    const promise = xhrTransport({
      body: new Blob(["x"]),
      method: "PUT",
      signal: controller.signal,
      url: "u",
    });

    controller.abort(new Error("stop"));
    await expect(promise).rejects.toMatchObject({ aborted: true });
  });

  test("detaches from a long-lived signal once each request settles", async () => {
    const instances: { aborts: number }[] = [];

    const Settling = class extends baseXhr() {
      aborts = 0;
      constructor() {
        super();
        instances.push(this);
      }
      override abort() {
        this.aborts += 1;
        super.abort();
      }
      override send() {
        this.dispatch(instances.length === 1 ? "load" : "error");
      }
    };

    (globalThis as { XMLHttpRequest?: unknown }).XMLHttpRequest = Settling;
    const controller = new AbortController();

    const send = () =>
      xhrTransport({
        body: new Blob(["x"]),
        method: "PUT",
        signal: controller.signal,
        url: "u",
      });

    await send();
    await expect(send()).rejects.toMatchObject({ code: "Provider" });
    // The shared signal outlives both requests; firing it later must not
    // reach back into either finished XHR.
    controller.abort();
    expect(instances.map((xhr) => xhr.aborts)).toEqual([0, 0]);
  });
});

describe("native file refs", () => {
  const REF_URI = "file:///docs/photo.png";

  // Serves the picker uri as bytes and everything else as the gateway.
  const refAwareFetch = (
    uploads: unknown,
    posts: unknown[] = []
  ): typeof fetch =>
    ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("file://")) {
        return Promise.resolve(
          new Response(new Blob(["native bytes!"], { type: "image/png" }))
        );
      }

      const payload = JSON.parse(String(init?.body)) as { op: string };
      posts.push(payload);

      const body =
        payload.op === "presign"
          ? { uploads }
          : { files: [{ contentType: "image/png", key: "k", size: 13 }] };

      return Promise.resolve(Response.json(body, { status: 200 }));
    }) as unknown as typeof fetch;

  const okTransport =
    (capture: (req: SendRequest) => void): Transport =>
    (req) => {
      capture(req);
      req.onProgress?.(0, 0);

      return Promise.resolve({ status: 200, text: "{}" });
    };

  test("isNativeFileRef accepts only uri-carrying plain objects", () => {
    expect(isNativeFileRef({ uri: "file:///x" })).toBe(true);
    expect(isNativeFileRef(null)).toBe(false);
    expect(isNativeFileRef("file:///x")).toBe(false);
    expect(isNativeFileRef(new Blob(["x"]))).toBe(false);
    expect(isNativeFileRef({ name: "no-uri" })).toBe(false);
  });

  test("keyless ref upload resolves to a Blob for a PUT target", async () => {
    const posts: { op: string; files?: { name: string; size: number }[] }[] =
      [];

    let sent: SendRequest | undefined;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: refAwareFetch(
        [{ id: "t", key: "k", target: { method: "PUT", url: "https://s/up" } }],
        posts
      ),
      transport: okTransport((req) => {
        sent = req;
      }),
    });

    const out = await client.upload({ type: "image/png", uri: REF_URI });
    expect(out.key).toBe("k");
    // The wire `contentType` surfaces as the outcome's `contentType`.
    expect(out.contentType).toBe("image/png");
    expect(sent?.body).toBeInstanceOf(Blob);
    // presign info derives the name from the uri; an unknown size is left
    // out (the token binds what's declared, so 0 would refuse the bytes)
    expect(posts[0]?.files?.[0]?.name).toBe("photo.png");
    expect(posts[0]?.files?.[0]).not.toHaveProperty("size");
  });

  test("keyless ref upload rides the form untouched on a POST target", async () => {
    const ref: NativeFileRef = {
      name: "pic.png",
      size: 5,
      type: "image/png",
      uri: REF_URI,
    };

    let sent: SendRequest | undefined;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: refAwareFetch([
        {
          id: "t",
          key: "k",
          target: {
            fields: { acl: "private" },
            method: "POST",
            url: "https://s/up",
          },
        },
      ]),
      transport: okTransport((req) => {
        sent = req;
      }),
    });

    const states: FileUploadState[] = [];
    await client.upload(ref, {
      onProgress: (_agg, perFile) => states.push(...perFile),
    });
    expect(sent?.body).toBe(ref);
    expect(sent?.fields).toEqual({ acl: "private" });
    expect(states[0]?.name).toBe("pic.png");
    expect(states[0]?.size).toBe(5);
  });

  test("explicit ref upload resolves bytes and uses the ref's type", async () => {
    let sent: SendRequest | undefined;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: refAwareFetch([]),
      transport: (req) => {
        sent = req;

        return Promise.resolve({
          status: 200,
          text: JSON.stringify({
            file: { contentType: "image/png", key: "k", size: 13 },
          }),
        });
      },
    });

    const out = await client.upload("k", { type: "image/png", uri: REF_URI });
    expect(out.size).toBe(13);
    expect(out.contentType).toBe("image/png");
    expect(sent?.body).toBeInstanceOf(Blob);
    expect(sent?.headers?.["content-type"]).toBe("image/png");
  });

  test("explicit contentType overrides the ref's type", async () => {
    let sent: SendRequest | undefined;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: refAwareFetch([]),
      transport: (req) => {
        sent = req;

        return Promise.resolve({
          status: 200,
          text: JSON.stringify({
            file: { contentType: "image/webp", key: "k", size: 13 },
          }),
        });
      },
    });

    await client.upload(
      "k",
      { type: "image/png", uri: REF_URI },
      {
        contentType: "image/webp",
      }
    );
    expect(sent?.headers?.["content-type"]).toBe("image/webp");
  });

  test("an unreadable ref uri rejects with a Provider error", async () => {
    const failing = ((input: RequestInfo | URL) =>
      Promise.resolve(
        String(input).startsWith("file://")
          ? new Response(null, { status: 404 })
          : new Response("{}", { status: 200 })
      )) as unknown as typeof fetch;

    const client = createFilesClient({
      endpoint: ENDPOINT,
      fetchImpl: failing,
    });

    await expect(
      client.upload("k", { uri: "file:///gone.png" })
    ).rejects.toThrow(/could not read upload source/u);
  });

  test("a raw-body transport path rejects an unresolved ref", async () => {
    const transport = fetchTransport(okStub);
    await expect(
      transport({ body: { uri: REF_URI }, method: "PUT", url: "https://s/up" })
    ).rejects.toThrow(/requires a presigned-POST target/u);
  });

  test("fetchTransport appends a ref to the form and reports its size", async () => {
    const RealFormData = globalThis.FormData;
    const parts: [string, unknown][] = [];
    globalThis.FormData = class {
      append(key: string, value: unknown) {
        parts.push([key, value]);
      }
    } as unknown as typeof FormData;

    try {
      const ref: NativeFileRef = { size: 5, uri: REF_URI };
      const totals: number[] = [];
      const transport = fetchTransport(okStub);
      await transport({
        body: ref,
        fields: { key: "k" },
        method: "POST",
        onProgress: (_loaded, total) => totals.push(total),
        url: "https://s/up",
      });
      expect(totals).toEqual([5, 5]);
      expect(parts).toEqual([
        ["key", "k"],
        ["file", ref],
      ]);
    } finally {
      globalThis.FormData = RealFormData;
    }
  });

  test("fetchTransport tolerates a null body", async () => {
    const totals: number[] = [];
    const transport = fetchTransport(okStub);
    await transport({
      body: null,
      method: "PUT",
      onProgress: (_loaded, total) => totals.push(total),
      url: "https://s/up",
    });
    expect(totals).toEqual([0, 0]);
  });

  test("progress helpers understand refs", () => {
    const named = initialState({
      name: "n.png",
      size: 7,
      type: "image/png",
      uri: REF_URI,
    });

    expect(named.name).toBe("n.png");
    expect(named.size).toBe(7);
    expect(named.type).toBe("image/png");

    const bare = initialState({ uri: "file:///a/b.pdf" });
    expect(bare.name).toBe("b.pdf");
    expect(bare.size).toBe(0);
    expect(bare.type).toBe("application/octet-stream");

    expect(fileName({ uri: "file:///dir/?query" })).toBe("blob");
  });
});
