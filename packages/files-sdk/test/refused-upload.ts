import { expect } from "bun:test";
import { once } from "node:events";
import type { Readable } from "node:stream";

const REFUSED = Object.assign(new Error("Forbidden"), {
  code: 403,
  status: 403,
  statusCode: 403,
});

/**
 * Reads the start of `body`, then refuses the upload and leaves the body as it
 * is, which is what most clients do. Bun's `fetch` cancels it, Node's doesn't.
 */
export const refuseUpload = async (
  body: ReadableStream<Uint8Array> | Readable
): Promise<never> => {
  if (body instanceof ReadableStream) {
    await body.getReader().read();
  } else {
    await once(body, "readable");
    body.read();
  }

  throw REFUSED;
};

/**
 * The source of a refused upload has to be closed, or free for its owner to
 * close: `transfer()` and `sync()` would keep a connection open per key.
 */
export const expectSourceReleased = async (
  upload: (source: ReadableStream<Uint8Array>) => Promise<unknown>,
  chunkBytes = 1024
): Promise<void> => {
  let closed = false;

  const source = new ReadableStream<Uint8Array>(
    {
      cancel() {
        closed = true;
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(chunkBytes));
      },
    },
    { highWaterMark: 0 }
  );

  await expect(upload(source)).rejects.toMatchObject({ name: "FilesError" });

  if (!closed) {
    await source.cancel();
  }

  expect(closed).toBe(true);
};
