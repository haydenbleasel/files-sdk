// The Node `IncomingMessage`/`ServerResponse` ↔ Web `Request`/`Response` seam
// shared by every Node-server binding (`express`, `koa`, `fastify`, `nitro`).
// Those frameworks hand you a Node request/response pair, but the gateway speaks
// Web `Request`/`Response`, so this marshals between them (`Readable.toWeb`/
// `fromWeb` + `pipeline`, the same seam the CLI uses) and wires a client
// disconnect through to the upstream read. Keeping it here means the
// disconnect-abort behaviour stays identical across the bindings instead of
// drifting in per-framework copies.

import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";

import type { FilesApi } from "../api/index.js";
import { isFunction, isObject, isString } from "./is.js";
import { toNodeReadable, toWebStream } from "./node-stream";
import { RouterError, toErrorResult } from "./router-core/envelope.js";
import { buildResponse } from "./router-core/web.js";

/** A Node request, optionally carrying Express's `originalUrl` (the pre-mount path). */
export type NodeLikeRequest = IncomingMessage & { originalUrl?: string };

/** Best-effort scheme: trust `x-forwarded-proto`, else the socket's TLS flag. */
const requestProtocol = (req: IncomingMessage): string => {
  const header = req.headers["x-forwarded-proto"];

  const forwarded = (Array.isArray(header) ? header[0] : header)
    ?.split(",")[0]
    ?.trim();

  if (forwarded) {
    return forwarded;
  }

  // `TLSSocket` sets `encrypted: true`; a plain `Socket` has no such field.
  const { socket } = req;

  return isObject(socket) && "encrypted" in socket && socket.encrypted === true
    ? "https"
    : "http";
};

/**
 * The origin a request was sent to. `Host` and `x-forwarded-proto` are the
 * client's to set, and a value like `app.test/other?` would end the host early
 * and put its own path in front of the one the framework routed. So anything
 * but a scheme and a bare host is refused rather than parsed.
 */
const requestBase = (req: IncomingMessage): string => {
  const protocol = requestProtocol(req);
  // HTTP/2 (`node:http2`'s compat API, Fastify's `http2: true`) carries the
  // host in the `:authority` pseudo-header and may send no `Host` at all, and
  // HTTP/1.0 needs neither.
  const authority = req.headers[":authority"];

  const host =
    req.headers.host || (isString(authority) && authority) || "localhost";

  const base = `${protocol}://${host}`;

  if (
    !/^https?$/iu.test(protocol) ||
    /[\s/\\?#@]/u.test(host) ||
    !URL.canParse(base)
  ) {
    throw new RouterError(
      "Validation",
      "invalid Host or X-Forwarded-Proto header",
      undefined,
      400
    );
  }

  return base;
};

/** The path and query of a request target, whatever form it arrived in. */
const pathOf = (target: string, base: string): string => {
  if (target.startsWith("/")) {
    return target;
  }

  const { pathname, search } = new URL(target, base);

  return pathname + search;
};

/**
 * Marshal a Node request into the Web `Request` the gateway consumes.
 *
 * `body` overrides the request stream: pass it when the payload doesn't live on
 * `req` as a readable stream (an in-process mock request carries it on a
 * property instead); `null` sends no body. `url` overrides the request path
 * (e.g. Koa's `ctx.originalUrl` under a mount).
 */
export const toWebRequest = (
  req: NodeLikeRequest,
  signal: AbortSignal,
  overrides: { body?: BodyInit | null; url?: string } = {}
): Request => {
  const base = requestBase(req);
  // The request target is only ever a path on this host. Resolving it against
  // the base would let it name the host instead: Node hands over `//evil.test/x`
  // (a network-path reference) or an absolute-form `http://evil.test/x`
  // verbatim, and the gateway's same-origin check would then compare a
  // cross-site `Origin` against the attacker's own host and pass it.
  const target = overrides.url ?? req.originalUrl ?? req.url ?? "/";
  const url = new URL(base + pathOf(target, base));

  // `rawHeaders` is a flat [k, v, k, v, …] list — appending each pair preserves
  // duplicates without the string|string[] branching of `req.headers`.
  const headers = new Headers();

  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    const name = req.rawHeaders[i];
    const value = req.rawHeaders[i + 1];

    // HTTP/2 pseudo-headers (`:method`, `:path`, `:authority`, `:scheme`)
    // aren't valid header names, so `Headers` would throw on them; what they
    // carry is already on the URL and method.
    if (name !== undefined && value !== undefined && !name.startsWith(":")) {
      headers.append(name, value);
    }
  }

  const method = req.method ?? "GET";
  const hasBody = method !== "GET" && method !== "HEAD";
  const init: RequestInit & { duplex?: "half" } = { headers, method, signal };

  if (hasBody && overrides.body !== null) {
    init.body = overrides.body ?? toWebStream(req);
    init.duplex = "half";
  }

  return new Request(url, init);
};

/**
 * Marshal a Node request and run the gateway on it. A request that names no
 * valid origin never reaches the gateway; it gets a 400 in the gateway's error
 * shape.
 */
export const dispatchNodeRequest = async (
  router: FilesApi,
  req: NodeLikeRequest,
  signal: AbortSignal,
  overrides: { body?: BodyInit | null; url?: string } = {}
): Promise<Response> => {
  let request: Request;

  try {
    request = toWebRequest(req, signal, overrides);
  } catch (error) {
    if (!(error instanceof RouterError)) {
      throw error;
    }

    return buildResponse({ kind: "json", ...toErrorResult(error) });
  }

  return await router.handle(request);
};

/** Flush a Web `Response` (status, headers, streamed body) onto the Node response. */
export const sendWebResponse = async (
  res: ServerResponse,
  response: Response
): Promise<void> => {
  res.statusCode = response.status;

  for (const [key, value] of response.headers) {
    res.setHeader(key, value);
  }

  if (response.body) {
    await pipeline(toNodeReadable(response.body), res);
  } else {
    res.end();
  }
};

/**
 * An `AbortSignal` that fires when the client disconnects before the response
 * finishes — for bindings that return the `Response` to the framework to flush
 * (e.g. Nitro). The connection socket's `close` is the one disconnect event
 * that fires across Node and Bun; `res`'s own `close` covers runtimes that
 * report the disconnect there first. Both listeners come off once `res`
 * finishes or closes, so a keep-alive socket serving many requests doesn't
 * accumulate one per request. A socket without an event API (an in-process
 * mock request) yields a signal that never aborts.
 */
export const abortSignalForNodeRequest = (
  req: IncomingMessage,
  res: ServerResponse
): AbortSignal => {
  const controller = new AbortController();
  const { socket } = req;

  if (!(isObject(socket) && isFunction(socket.once))) {
    return controller.signal;
  }

  const listeners = {
    abortUnlessFinished: (): void => {
      if (!res.writableFinished) {
        controller.abort();
      }

      listeners.detach();
    },
    detach: (): void => {
      socket.removeListener("close", listeners.abortUnlessFinished);
      res.removeListener("close", listeners.abortUnlessFinished);
      res.removeListener("finish", listeners.detach);
    },
  };

  const { abortUnlessFinished, detach } = listeners;
  socket.once("close", abortUnlessFinished);
  res.once("close", abortUnlessFinished);
  res.once("finish", detach);

  return controller.signal;
};

/**
 * Run the gateway against a Node request/response pair: marshal the request,
 * dispatch, and flush the response, wiring a client disconnect through to the
 * upstream read. This is the whole binding for `express`/`koa`/`fastify` — each
 * only has to hand over its underlying `(req, res)`.
 */
export const handleNodeRequest = async (
  router: FilesApi,
  req: NodeLikeRequest,
  res: ServerResponse,
  overrides: { url?: string } = {}
): Promise<void> => {
  // Wire a client disconnect through to the upstream read: abort the signal the
  // proxy-download path threads into `files.download` when the client goes away
  // before the response finishes. The connection socket's `close` is the one
  // disconnect event that fires across Node and Bun; `writableFinished` guards
  // it so a normally-completed (or keep-alive) socket never aborts.
  const controller = new AbortController();

  const onClose = () => {
    if (!res.writableFinished) {
      controller.abort();
    }
  };

  req.socket?.once("close", onClose);

  try {
    const response = await dispatchNodeRequest(
      router,
      req,
      controller.signal,
      overrides
    );

    await sendWebResponse(res, response);
  } catch {
    // `router.handle` never throws (it returns an error Response), so this is a
    // marshalling/transport failure — disconnect mid-stream, or a malformed
    // request line. Send a 500 only if nothing has been written yet.
    if (!res.headersSent) {
      res.statusCode = 500;
      res.end();
    }
  } finally {
    req.socket?.removeListener("close", onClose);
  }
};
