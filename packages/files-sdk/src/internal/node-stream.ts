import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";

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
