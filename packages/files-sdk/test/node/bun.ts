import dns from "node:dns";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { gzipSync } from "node:zlib";

// The parts of the `Bun` global that the tests use, on Node.

interface ServeOptions {
  error?: (error: unknown) => Promise<Response> | Response;
  fetch: (request: Request, server: BunServer) => Promise<Response> | Response;
  port?: number;
}

interface BunServer {
  hostname: string;
  port: number;
  stop: (closeActiveConnections?: boolean) => Promise<void>;
  url: URL;
}

/** Listen on a local port that is known at once, as `Bun.serve()` does. */
const listen = (server: Server, port: number): number => {
  const { lookup } = dns;

  // Node looks up even an IP address first, and has no port until that answers.
  dns.lookup = ((...args: unknown[]) => {
    const answer = args.at(-1) as (...found: unknown[]) => void;
    answer(null, "127.0.0.1", 4);
  }) as typeof lookup;

  try {
    server.listen(port, "127.0.0.1");
  } finally {
    dns.lookup = lookup;
  }

  return (server.address() as AddressInfo).port;
};

const requestOf = (req: IncomingMessage, signal: AbortSignal): Request => {
  const headers = new Headers();

  for (let i = 0; i < req.rawHeaders.length; i += 2) {
    headers.append(req.rawHeaders[i] ?? "", req.rawHeaders[i + 1] ?? "");
  }

  const hasBody = req.method !== "GET" && req.method !== "HEAD";

  return new Request(`http://${req.headers.host}${req.url}`, {
    headers,
    method: req.method,
    signal,
    ...(hasBody && {
      body: Readable.toWeb(req) as unknown as ReadableStream,
      duplex: "half",
    }),
  });
};

const send = async (
  response: Response,
  res: ServerResponse,
  isHead: boolean
): Promise<void> => {
  res.statusCode = response.status;
  res.setHeaders(response.headers);

  if (!response.body || isHead) {
    res.end();

    return;
  }

  const reader = response.body.getReader();

  try {
    const first = await reader.read();
    const second = first.done ? first : reader.read();
    const isWhole = await Promise.race([second, sleep(0)]);

    // Bun knows the length of a body that isn't a stream, and sends it.
    if (isWhole?.done && !response.headers.has("content-length")) {
      res.setHeader("content-length", first.value?.byteLength ?? 0);
    }

    for (
      let part = first;
      !part.done;
      // eslint-disable-next-line no-await-in-loop -- one reader, in order
      part = part === first ? await second : await reader.read()
    ) {
      res.write(part.value);
    }

    res.end();
  } catch {
    res.destroy();
  }
};

const serve = (options: ServeOptions): BunServer => {
  const server = createServer(async (req, res) => {
    const client = new AbortController();

    res.on("close", () => {
      if (!res.writableFinished) {
        client.abort();
      }
    });

    let response: Response;

    try {
      response = await options.fetch(requestOf(req, client.signal), api);
    } catch (error) {
      response = options.error
        ? await options.error(error)
        : new Response(String(error), { status: 500 });
    }

    await send(response, res, req.method === "HEAD");
  });

  const port = listen(server, options.port ?? 0);

  const api: BunServer = {
    hostname: "localhost",
    port,
    async stop() {
      const closed = Promise.withResolvers<null>();
      server.close(() => closed.resolve(null));
      server.closeAllConnections();
      await closed.promise;
    },
    url: new URL(`http://localhost:${port}/`),
  };

  return api;
};

export const bun = {
  file: (at: string) => ({
    json: async (): Promise<unknown> => JSON.parse(await readFile(at, "utf-8")),
    text: () => readFile(at, "utf-8"),
  }),
  // A plain array, as on Bun, so that it equals the bytes read back.
  gzipSync: (data: string | Uint8Array) => new Uint8Array(gzipSync(data)),
  serve,
  sleep: (ms: number) => sleep(ms),
  async write(at: string, data: BodyInit) {
    await mkdir(path.dirname(at), { recursive: true });
    await writeFile(at, await new Response(data).bytes());
  },
};
