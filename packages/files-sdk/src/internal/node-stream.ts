import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

import type { Body } from "../index.js";
import { collectStream, normalizeBody } from "./core.js";

/**
 * Stop a `Readable` from sending what it has buffered once it's destroyed. One
 * that was about to flow still does, and Node's `toWeb` passes the chunk to a
 * web stream that has closed, which ends the process: the exception comes from
 * an event handler, where no caller can catch it.
 */
const stopOnDestroy = (readable: Readable): void => {
  const destroy = readable.destroy.bind(readable);

  readable.destroy = (error) => {
    readable.pause();

    return destroy(error);
  };

  // node-fetch reports an abort with a bare `error` event, and leaves the body
  // to flow.
  readable.once("error", () => {
    readable.destroy();
  });
};

// Node declares its own `ReadableStream` in `node:stream/web` — the same
// platform class the DOM lib types as the global `ReadableStream`, but the two
// declarations disagree on a few members (Node adds `blob()`/`text()`/...), so
// TS considers them unrelated in both directions and rejects a direct
// assertion. Both agree on the async-iterable surface, so these two seams
// route the value through that shared surface: the value is one class
// throughout and the single assertion only picks the declaration. Every
// Node-side adapter converts through here instead of repeating the dance.

/** View a Node `Readable` as the web `ReadableStream` the SDK's `Body` speaks. */
export const toWebStream = (readable: Readable): ReadableStream<Uint8Array> => {
  // A lazily read body can fail before anyone reads it: the connection drops,
  // or the signal fires. Node's `toWeb` turns a `Readable` that is already
  // destroyed into an empty stream that closes normally, so the failure would
  // read as a successful zero-byte body. Hand back a stream that errors.
  if (readable.destroyed && !readable.readableEnded) {
    return new ReadableStream<Uint8Array>({
      start(controller) {
        controller.error(
          readable.errored ?? new Error("stream closed before it was read")
        );
      },
    });
  }

  stopOnDestroy(readable);
  const stream: AsyncIterable<Uint8Array> = Readable.toWeb(readable);

  // SAFETY: `Readable.toWeb` returns the platform `ReadableStream` (see
  // above); only its declared type differs.
  return stream as ReadableStream<Uint8Array>;
};

const ignore = (): void => {
  // Reported by whatever reads the stream.
};

/**
 * Let a `Readable` fail before anyone reads it. An `error` event nobody listens
 * for ends the process, and a lazily read body has no listener until it's
 * read. Whoever reads it afterwards still gets the error.
 */
export const holdErrors = (readable: Readable): Readable =>
  readable.on("error", ignore);

const holdBody = async <Opened>(
  opening: Promise<Opened>,
  bodyOf: (opened: Opened) => Readable | ReadableStream<Uint8Array>
): Promise<Opened> => {
  const opened = await opening;
  const body = bodyOf(opened);

  if (body instanceof Readable) {
    holdErrors(body);
  }

  return opened;
};

const closeBody = async <Opened>(
  opening: Promise<Opened>,
  bodyOf: (opened: Opened) => Readable | ReadableStream<Uint8Array>
): Promise<void> => {
  try {
    const body = bodyOf(await opening);

    if (body instanceof Readable) {
      body.destroy();
    } else {
      await body.cancel();
    }
  } catch {
    // It never opened, or broke by itself.
  }
};

/**
 * Wait for the two halves of a streamed download, its metadata and its body. If
 * the metadata fails, nobody will read the body, and an unread body keeps its
 * connection open. So it is closed, also when it only opens later: the caller
 * gets the metadata's error without waiting for that. A body that breaks before
 * anyone reads it reports that to its reader (see `holdErrors`).
 */
export const withMetadata = async <Metadata, Opened>(
  metadata: Promise<Metadata>,
  opening: Promise<Opened>,
  bodyOf: (opened: Opened) => Readable | ReadableStream<Uint8Array>
): Promise<[Metadata, Opened]> => {
  const held = holdBody(opening, bodyOf);

  try {
    return await Promise.all([metadata, held]);
  } catch (error) {
    void closeBody(held, bodyOf);
    throw error;
  }
};

/**
 * Wrap a web `ReadableStream` as a Node `Readable` so it can be piped.
 * Aborting `signal` destroys it, which cancels `web`: a client that is told to
 * abort doesn't always let go of the body it was reading.
 */
export const toNodeReadable = (
  web: ReadableStream<Uint8Array>,
  signal?: AbortSignal
): Readable => {
  const stream: AsyncIterable<Uint8Array> = web;

  // SAFETY: `stream` is the platform `ReadableStream` `Readable.fromWeb`
  // consumes (see above); only its declared type differs.
  const readable = Readable.fromWeb(
    stream as NodeReadableStream<Uint8Array>,
    signal && { signal }
  );

  // The abort can come before the client listens for errors.
  return holdErrors(readable);
};

/** View bytes as a `Buffer` without copying them. */
export const uint8ToBuffer = (u8: Uint8Array): Buffer =>
  Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);

/** `normalizeBody` for an SDK that only uploads a whole `Buffer`. */
export const bufferBody = async (
  body: Body,
  contentTypeHint: string | undefined,
  signal: AbortSignal | undefined
): Promise<{ contentType: string; data: Buffer }> => {
  const { contentType, data } = await normalizeBody(body, contentTypeHint);

  return {
    contentType,
    data: uint8ToBuffer(
      data instanceof Uint8Array ? data : await collectStream(data, signal)
    ),
  };
};
