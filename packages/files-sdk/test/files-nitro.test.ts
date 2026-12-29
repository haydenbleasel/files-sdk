import { afterEach, describe, expect, test } from "bun:test";
import { once } from "node:events";
import { createServer, request as httpRequest, Agent } from "node:http";
import type { IncomingMessage, Server } from "node:http";
import { connect } from "node:net";
import type { AddressInfo, Socket } from "node:net";
import { Readable } from "node:stream";
import { setImmediate, setTimeout } from "node:timers/promises";

import {
  createApp,
  eventHandler,
  toNodeListener,
  toPlainHandler,
  toWebHandler,
} from "h3";
import { defineHandler, H3 } from "h3v2";

import type { FilesApi } from "../src/api/index.js";
import { createFilesRouter } from "../src/api/index.js";
import { createFiles } from "../src/index.js";
import { sendWebResponse } from "../src/internal/node-http.js";
import { memory } from "../src/memory/index.js";
import { createRouteHandler } from "../src/nitro/index.js";
import type { NitroEvent } from "../src/nitro/index.js";

// Drive the binding through a real Node server, shaping a minimal h3 1 event
// (`{ node: { req, res } }`) the way Nitro 2 does, then flush the Response the
// handler returns — exactly what Nitro does after the event handler resolves.
let server: Server | undefined;

const serve = (router: FilesApi): Promise<string> => {
  const handler = createRouteHandler(router);

  const s = createServer((req, res) => {
    const event: NitroEvent = { node: { req, res } };
    handler(event)
      .then((response) => sendWebResponse(res, response))
      .catch(() => {
        if (!res.headersSent) {
          res.statusCode = 500;
          res.end();
        }
      });
  });

  server = s;
  const ready = Promise.withResolvers<string>();
  s.listen(0, "127.0.0.1", () => {
    const addr = s.address() as AddressInfo;
    ready.resolve(`http://127.0.0.1:${addr.port}/api/files`);
  });

  return ready.promise;
};

afterEach(async () => {
  const s = server;

  if (!s) {
    return;
  }

  server = undefined;
  const closed = Promise.withResolvers<null>();
  s.close(() => {
    closed.resolve(null);
  });
  await closed.promise;
});

describe("files-sdk/nitro", () => {
  test("marshals the h3 event into a Request and answers a gateway op", async () => {
    const router = createFilesRouter({
      files: createFiles({ adapter: memory() }),
      operations: ["capabilities"],
    });

    const url = await serve(router);

    const res = await fetch(url, {
      body: JSON.stringify({ op: "capabilities" }),
      headers: { "content-type": "application/json" },
      method: "POST",
    });

    expect(res.status).toBe(200);
    const body = (await res.json()) as { capabilities: { rangeRead: boolean } };
    expect(typeof body.capabilities.rangeRead).toBe("boolean");
  });

  test("forwards the method and streams a PUT body to the gateway", async () => {
    const router: FilesApi = {
      handle: async (req) => new Response(`${req.method}:${await req.text()}`),
    };

    const url = await serve(router);

    const res = await fetch(`${url}?op=upload&key=a.txt`, {
      body: "the-bytes",
      method: "PUT",
    });

    expect(await res.text()).toBe("PUT:the-bytes");
  });

  test("aborts the request signal when the client disconnects mid-stream", async () => {
    const upstreamAborted = Promise.withResolvers<null>();

    const router: FilesApi = {
      handle: (req) =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array([1]));
                req.signal.addEventListener("abort", () => {
                  upstreamAborted.resolve(null);

                  // The binding may already have cancelled the stream when it
                  // tore down the response (Bun does); closing again throws.
                  try {
                    controller.close();
                  } catch {
                    // already closed by the binding
                  }
                });
              },
            })
          )
        ),
    };

    const url = await serve(router);

    const ac = new AbortController();
    const res = await fetch(url, { signal: ac.signal });
    // Read the first chunk, then drop the connection.
    await res.body?.getReader().read();
    ac.abort();

    // Resolves only once `abortSignalForNodeRequest` forwarded the socket close
    // to the signal the gateway threads into `files.download`.
    await upstreamAborted.promise;
    expect(true).toBe(true);
  });

  test("does not accumulate socket listeners across keep-alive requests", async () => {
    const counts: number[] = [];

    const handler = createRouteHandler({
      handle: () => Promise.resolve(new Response("ok")),
    });

    const s = createServer((req, res) => {
      const event: NitroEvent = { node: { req, res } };
      res.once("close", () => {
        counts.push(req.socket.listenerCount("close"));
      });
      void handler(event).then((response) => sendWebResponse(res, response));
    });

    server = s;
    const ready = Promise.withResolvers<number>();
    s.listen(0, "127.0.0.1", () => {
      ready.resolve((s.address() as AddressInfo).port);
    });
    const port = await ready.promise;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });

    for (let i = 0; i < 15; i += 1) {
      const done = Promise.withResolvers<null>();

      const req = httpRequest(
        { agent, host: "127.0.0.1", method: "GET", path: "/api/files", port },
        (res: IncomingMessage) => {
          res.resume();
          res.on("end", () => done.resolve(null));
        }
      );

      req.end();
      // oxlint-disable-next-line no-await-in-loop -- sequential requests share one keep-alive socket
      await done.promise;
    }

    agent.destroy();
    expect(counts).toHaveLength(15);
    // Every request detached its listener: the count never grows.
    expect(new Set(counts).size).toBe(1);
  });
});

const capabilitiesRouter = () =>
  createFilesRouter({
    files: createFiles({ adapter: memory() }),
    operations: ["capabilities"],
    secret: "nitro-secret",
  });

// Nitro's `localFetch` hands the route a node-mock-http request: no socket
// event API, payload on `req.body`.
const mockEvent = (
  fields: Record<string, unknown>,
  method = "POST"
): NitroEvent => ({
  node: {
    req: {
      __unenv__: {},
      headers: { host: "app.test" },
      method,
      rawHeaders: ["host", "app.test"],
      socket: {},
      url: "/api/files",
      ...fields,
    },
    res: {},
  },
});

const echo: FilesApi = {
  handle: async (req) =>
    new Response(
      `${req.method} ${new URL(req.url).pathname}:${await req.text()}`
    ),
};

describe("files-sdk/nitro — in-process requests", () => {
  test("uses the event's Web Request when h3 has one (toWebHandler)", async () => {
    const app = createApp();
    app.use(
      "/api/files",
      eventHandler(createRouteHandler(capabilitiesRouter()))
    );

    const res = await toWebHandler(app)(
      new Request("https://app.test/api/files", {
        body: JSON.stringify({ op: "capabilities" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { capabilities: { rangeRead: boolean } };
    expect(typeof body.capabilities.rangeRead).toBe("boolean");
  });

  test("reads a node-mock-http request's body from the event (toPlainHandler)", async () => {
    const app = createApp();
    app.use(
      "/api/files",
      eventHandler(createRouteHandler(capabilitiesRouter()))
    );

    const res = await toPlainHandler(app)({
      body: JSON.stringify({ op: "capabilities" }),
      headers: { "content-type": "application/json", host: "app.test" },
      method: "POST",
      path: "/api/files",
    });

    expect(res.status).toBe(200);
    const text = await new Response(res.body as BodyInit).text();
    expect(JSON.parse(text).capabilities).toBeDefined();
  });

  test("reads req.body / req.rawBody in every shape h3 accepts", async () => {
    const handler = createRouteHandler(echo);

    const cases: [Record<string, unknown>, string][] = [
      [{ body: "text" }, "text"],
      [{ body: new TextEncoder().encode("bytes") }, "bytes"],
      [{ body: { op: "capabilities" } }, '{"op":"capabilities"}'],
      [
        { body: Readable.from([Buffer.from("node-")], { objectMode: false }) },
        "node-",
      ],
      [{ body: 42 }, "42"],
      [{ rawBody: "raw" }, "raw"],
      [{ body: null }, ""],
      [{}, ""],
    ];

    for (const [fields, expected] of cases) {
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      const res = await handler(mockEvent(fields));
      // oxlint-disable-next-line no-await-in-loop -- sequential assertions
      expect(await res.text()).toBe(`POST /api/files:${expected}`);
    }

    const get = await handler(mockEvent({ body: "ignored" }, "GET"));
    expect(await get.text()).toBe("GET /api/files:");
  });
});

describe("files-sdk/nitro — invalid Host", () => {
  test("is answered 400 before the gateway sees it", async () => {
    const res = await createRouteHandler(echo)(
      mockEvent({ headers: { host: "app.test/other?x=" } })
    );

    expect(res.status).toBe(400);
  });

  test("any other failure to marshal the request still rejects", async () => {
    await expect(
      createRouteHandler(echo)(mockEvent({ rawHeaders: ["bad name", "x"] }))
    ).rejects.toThrow(TypeError);
  });
});

// A raw socket, so a test decides when the client reads and when it leaves.
const connectTo = async (router: FilesApi) => {
  const app = createApp();
  app.use("/api/files", eventHandler(createRouteHandler(router)));
  const s = createServer(toNodeListener(app));
  server = s;
  const listening = Promise.withResolvers<null>();
  s.listen(0, "127.0.0.1", () => listening.resolve(null));
  await listening.promise;

  const socket = connect((s.address() as AddressInfo).port, "127.0.0.1");
  socket.write(
    "GET /api/files HTTP/1.1\r\nHost: app.test\r\nConnection: close\r\n\r\n"
  );

  return socket;
};

const answerWith = (stream: ReadableStream<Uint8Array>): FilesApi => ({
  handle: () => Promise.resolve(new Response(stream)),
});

// Reads the start of the answer, then stops until every buffer on the way is
// full and the server has nothing left to do but wait.
const stallClient = async (socket: Socket, read: { chunks: number }) => {
  await once(socket, "data");
  socket.pause();

  let before: number;

  do {
    before = read.chunks;
    // oxlint-disable-next-line no-await-in-loop -- polling until the reads stop
    await setTimeout(100);
  } while (read.chunks !== before);
};

// h3 1 flushes the `Response` itself: it writes each chunk without waiting for
// `drain`, and never cancels the body.
describe("files-sdk/nitro — h3 1 flushing a body", () => {
  const CHUNK = new Uint8Array(64 * 1024).fill(7);
  const CHUNKS = 1024;

  const makeBody = () => {
    const cancelled = Promise.withResolvers<null>();
    const read = { chunks: 0 };

    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled.resolve(null);
      },
      async pull(controller) {
        // A turn between chunks, as a read from storage takes.
        await setImmediate();

        if (read.chunks === CHUNKS) {
          controller.close();
        } else {
          read.chunks += 1;
          controller.enqueue(CHUNK);
        }
      },
    });

    return { cancelled: cancelled.promise, read, stream };
  };

  test("reads the body only as fast as the client takes it", async () => {
    const { read, stream } = makeBody();
    const socket = await connectTo(answerWith(stream));
    let received = 0;
    socket.on("data", (data) => {
      received += data.length;
    });
    await stallClient(socket, read);
    expect(read.chunks).toBeLessThan(CHUNKS);

    socket.resume();
    await once(socket, "close");
    expect(read.chunks).toBe(CHUNKS);
    expect(received).toBeGreaterThan(CHUNKS * CHUNK.length);
  });

  test("a response without a body goes through as it is", async () => {
    const url = await serve({
      handle: () => Promise.resolve(new Response(null, { status: 204 })),
    });

    const res = await fetch(url);
    expect(res.status).toBe(204);
    expect(await res.text()).toBe("");
  });

  test("cancels the body when the client leaves", async () => {
    const { cancelled, read, stream } = makeBody();
    const socket = await connectTo(answerWith(stream));
    await once(socket, "data");
    socket.destroy();
    await cancelled;
    expect(read.chunks).toBeLessThan(CHUNKS);
  });

  test("cancels the body of a stalled client that leaves", async () => {
    const { cancelled, read, stream } = makeBody();
    const socket = await connectTo(answerWith(stream));
    await stallClient(socket, read);
    socket.destroy();
    await cancelled;
    expect(read.chunks).toBeLessThan(CHUNKS);
  });

  test("cancels a body that's only ready once the client has left", async () => {
    const { cancelled, read, stream } = makeBody();
    const asked = Promise.withResolvers<null>();

    const socket = await connectTo({
      handle: async (req) => {
        asked.resolve(null);
        await once(req.signal, "abort");

        return new Response(stream);
      },
    });

    await asked.promise;
    socket.destroy();
    await cancelled;
    expect(read.chunks).toBeLessThan(CHUNKS);
  });
});

// h3 2 (Nitro 3) hands every runtime a Web Request on `event.req`.
describe("files-sdk/nitro — h3 2", () => {
  test("answers a gateway op from h3 2's Web Request", async () => {
    const app = new H3().all(
      "/api/files",
      defineHandler(createRouteHandler(capabilitiesRouter()))
    );

    const res = await app.fetch(
      new Request("https://app.test/api/files", {
        body: JSON.stringify({ op: "capabilities" }),
        headers: { "content-type": "application/json" },
        method: "POST",
      })
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as { capabilities: { rangeRead: boolean } };
    expect(typeof body.capabilities.rangeRead).toBe("boolean");
  });

  test("passes h3 2's request through untouched, body and all", async () => {
    const app = new H3().all(
      "/api/files",
      defineHandler(createRouteHandler(echo))
    );

    const res = await app.fetch(
      new Request("https://app.test/api/files?op=upload&key=a.txt", {
        body: "the-bytes",
        method: "PUT",
      })
    );

    expect(await res.text()).toBe("PUT /api/files:the-bytes");
  });

  test("prefers the Web Request over h3 2's deprecated node getter", async () => {
    const res = await createRouteHandler(echo)({
      node: { req: {} },
      req: new Request("https://app.test/api/files", { method: "DELETE" }),
    });

    expect(await res.text()).toBe("DELETE /api/files:");
  });

  test("rejects an event with neither a Web Request nor a Node pair", async () => {
    const handler = createRouteHandler(echo);
    await expect(handler({})).rejects.toThrow(/neither a Web Request/u);
    await expect(handler({ node: { req: {} } })).rejects.toThrow(
      /neither a Web Request/u
    );
  });
});
