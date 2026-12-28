import { describe, expect, test } from "bun:test";
import {
  createServer as createHttpServer,
  request as httpRequest,
} from "node:http";
import type { IncomingMessage } from "node:http";
import { connect, constants, createServer } from "node:http2";
import type { AddressInfo } from "node:net";
import { json } from "node:stream/consumers";

import type { FilesApi } from "../src/api/index.js";
import { createFilesRouter } from "../src/api/index.js";
import { createFiles } from "../src/index.js";
import type { NodeLikeRequest } from "../src/internal/node-http.js";
import { handleNodeRequest, toWebRequest } from "../src/internal/node-http.js";
import { memory } from "../src/memory/index.js";

// The shape `node:http2`'s compat API hands a request handler: the
// pseudo-headers ride in `rawHeaders`/`headers`, and there may be no `Host`.
const http2Request = (
  rawHeaders: string[],
  headers: Record<string, string>
): NodeLikeRequest =>
  ({
    headers,
    method: "GET",
    rawHeaders,
    socket: {},
    url: "/api/files?op=download&key=a.txt",
  }) as unknown as NodeLikeRequest & IncomingMessage;

describe("toWebRequest", () => {
  test.each([
    ["//evil.test/api/files?op=list", "//evil.test/api/files"],
    ["/\\evil.test/api/files?op=list", "//evil.test/api/files"],
    ["http://evil.test/api/files?op=list", "/api/files"],
    ["http://evil.test//other.test/api?op=list", "//other.test/api"],
  ])("a request target never names the host: %s", (target, pathname) => {
    const req = toWebRequest(
      {
        headers: { host: "app.test" },
        method: "GET",
        rawHeaders: ["host", "app.test"],
        socket: {},
        url: target,
      } as unknown as NodeLikeRequest,
      new AbortController().signal
    );

    const url = new URL(req.url);
    expect(url.origin).toBe("http://app.test");
    expect(url.pathname).toBe(pathname);
    expect(url.search).toBe("?op=list");
  });

  test("drops HTTP/2 pseudo-headers and takes the host from :authority", () => {
    const req = toWebRequest(
      http2Request(
        [
          ":method",
          "GET",
          ":path",
          "/api/files?op=download&key=a.txt",
          ":authority",
          "app.test:8443",
          ":scheme",
          "https",
          "accept",
          "*/*",
        ],
        { ":authority": "app.test:8443", accept: "*/*" }
      ),
      new AbortController().signal
    );

    expect(req.url).toBe(
      "http://app.test:8443/api/files?op=download&key=a.txt"
    );
    expect([...req.headers.keys()]).toEqual(["accept"]);
  });

  test("a Host header still wins over :authority", () => {
    const req = toWebRequest(
      http2Request(["host", "host.test"], {
        ":authority": "authority.test",
        host: "host.test",
      }),
      new AbortController().signal
    );

    expect(new URL(req.url).host).toBe("host.test");
  });

  test("a TLS socket makes the request https", () => {
    const req = toWebRequest(
      {
        ...http2Request(["host", "secure.test"], { host: "secure.test" }),
        socket: { encrypted: true },
      } as unknown as NodeLikeRequest,
      new AbortController().signal
    );

    expect(new URL(req.url).protocol).toBe("https:");
  });
});

const requestWith = (headers: Record<string, string>): Request =>
  toWebRequest(http2Request([], headers), new AbortController().signal);

describe("toWebRequest — Host and X-Forwarded-Proto", () => {
  test.each([
    ["app.test", "http://app.test"],
    ["App.Test:8443", "http://app.test:8443"],
    ["app.test:80", "http://app.test"],
    ["my_service:3000", "http://my_service:3000"],
    ["127.0.0.1:3000", "http://127.0.0.1:3000"],
    ["[::1]:3000", "http://[::1]:3000"],
    ["xn--bcher-kva.test", "http://xn--bcher-kva.test"],
    ["", "http://localhost"],
  ])("accepts the host %p", (host, origin) => {
    expect(new URL(requestWith({ host }).url).origin).toBe(origin);
    expect(new URL(requestWith({ ":authority": host }).url).origin).toBe(
      origin
    );
  });

  test("falls back to localhost without a Host (HTTP/1.0)", () => {
    expect(new URL(requestWith({}).url).origin).toBe("http://localhost");
  });

  test.each([
    ["https", "https:"],
    ["HTTPS", "https:"],
    ["https, http", "https:"],
    ["http,https", "http:"],
    [" https ", "https:"],
    ["", "http:"],
  ])("accepts the forwarded scheme %p", (proto, protocol) => {
    const req = requestWith({ host: "app.test", "x-forwarded-proto": proto });
    expect(new URL(req.url).protocol).toBe(protocol);
  });

  test.each([
    { host: "app.test/other?x=" },
    { host: "app.test\\other?x=" },
    { host: "app.test?x=" },
    { host: "app.test#x" },
    { host: "user@app.test" },
    { host: "app.test, other.test" },
    { host: "app.test:port" },
    { host: "::1" },
    { ":authority": "app.test/other?x=" },
    { host: "app.test", "x-forwarded-proto": "http://app.test/other?x=" },
    { host: "app.test", "x-forwarded-proto": "ftp" },
  ])("refuses %p", (headers) => {
    expect(() =>
      requestWith(headers as unknown as Record<string, string>)
    ).toThrow("invalid Host or X-Forwarded-Proto header");
  });
});

describe("handleNodeRequest — a request with no valid origin", () => {
  // Two routers on one server, as an app mounts them: a crafted header must not
  // reach one router and look like a request for the other.
  test.each([
    { host: "app.test/api/public?x=" },
    { host: "app.test", "x-forwarded-proto": "http://app.test/api/public?x=" },
  ])("is answered 400 before the gateway sees it: %p", async (headers) => {
    const seen: string[] = [];

    const router: FilesApi = {
      handle: (req) => {
        seen.push(new URL(req.url).pathname);

        return Promise.resolve(new Response("ok"));
      },
    };

    const server = createHttpServer((req, res) => {
      void handleNodeRequest(router, req, res);
    });

    const listening = Promise.withResolvers<null>();
    server.listen(0, "127.0.0.1", () => listening.resolve(null));
    await listening.promise;
    const { port } = server.address() as AddressInfo;

    try {
      const answered = Promise.withResolvers<IncomingMessage>();

      httpRequest(
        { headers, host: "127.0.0.1", path: "/api/private", port },
        answered.resolve
      ).end();

      const res = await answered.promise;
      expect(res.statusCode).toBe(400);
      expect(await json(res)).toEqual({
        error: {
          code: "Validation",
          message: "invalid Host or X-Forwarded-Proto header",
        },
      });
      expect(seen).toEqual([]);
    } finally {
      const closed = Promise.withResolvers<null>();
      server.close(() => closed.resolve(null));
      await closed.promise;
    }
  });
});

describe("handleNodeRequest over node:http2", () => {
  test("serves a gateway op instead of failing every request", async () => {
    const files = createFiles({ adapter: memory() });
    await files.upload("a.txt", "hello");

    const router: FilesApi = createFilesRouter({
      files,
      operations: ["head"],
      secret: "s",
    });

    const server = createServer((req, res) => {
      void handleNodeRequest(
        router,
        // SAFETY: the compat request/response carry every member the bridge
        // reads (`rawHeaders`, `headers`, `method`, `url`, `socket`, and the
        // response's status/header/stream API).
        req as unknown as NodeLikeRequest,
        res as never
      );
    });

    const listening = Promise.withResolvers<null>();
    server.listen(0, () => listening.resolve(null));
    await listening.promise;
    const { port } = server.address() as AddressInfo;
    const client = connect(`http://localhost:${port}`);

    try {
      const done = Promise.withResolvers<{ status: number; body: string }>();

      const stream = client.request({
        ":method": "POST",
        ":path": "/api/files",
        "content-type": "application/json",
      });

      let status = 0;
      let body = "";
      stream.on("response", (headers) => {
        status = Number(headers[":status"]);
      });
      stream.setEncoding("utf-8");
      stream.on("data", (chunk: string) => {
        body += chunk;
      });
      stream.on("end", () => done.resolve({ body, status }));
      stream.on("error", done.reject);
      stream.end(JSON.stringify({ key: "a.txt", op: "head" }));
      const result = await done.promise;
      expect(result.status).toBe(200);
      expect(
        (JSON.parse(result.body) as { file: { key: string } }).file.key
      ).toBe("a.txt");
    } finally {
      client.close();
      const closed = Promise.withResolvers<null>();
      server.close(() => closed.resolve(null));
      await closed.promise;
    }
  });

  test("cancelling one request aborts its signal, and only its own", async () => {
    const signals = new Map<string, AbortSignal>();
    const reached = Promise.withResolvers<null>();
    const aborted = Promise.withResolvers<null>();

    const router: FilesApi = {
      handle: async (req) => {
        const { pathname } = new URL(req.url);
        signals.set(pathname, req.signal);

        if (pathname === "/cancelled") {
          req.signal.addEventListener("abort", () => aborted.resolve(null));
          reached.resolve(null);
          await aborted.promise;
        }

        return new Response("ok");
      },
    };

    const server = createServer((req, res) => {
      void handleNodeRequest(
        router,
        req as unknown as NodeLikeRequest,
        res as never
      );
    });

    const listening = Promise.withResolvers<null>();
    server.listen(0, () => listening.resolve(null));
    await listening.promise;
    const { port } = server.address() as AddressInfo;
    const client = connect(`http://localhost:${port}`);

    try {
      const cancelled = client.request({ ":path": "/cancelled" });
      cancelled.on("error", () => {});
      await reached.promise;
      cancelled.close(constants.NGHTTP2_CANCEL);
      await aborted.promise;

      // The connection is still open, and a request that finishes on it leaves
      // its signal alone.
      const finished = Promise.withResolvers<null>();
      const stream = client.request({ ":path": "/finished" });
      stream.resume();
      stream.on("close", () => finished.resolve(null));
      stream.on("error", finished.reject);
      await finished.promise;
      expect(signals.get("/cancelled")?.aborted).toBe(true);
      expect(signals.get("/finished")?.aborted).toBe(false);
    } finally {
      client.close();
      const closed = Promise.withResolvers<null>();
      server.close(() => closed.resolve(null));
      await closed.promise;
    }
  });
});
