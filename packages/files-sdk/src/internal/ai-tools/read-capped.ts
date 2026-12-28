import type { FilesError } from "../errors.js";

/**
 * Drain `stream` into one buffer, refusing to hold more than `limit` bytes.
 * The `head()` pre-check can't be trusted on its own — the object can be
 * replaced between the two calls, or an adapter or plugin can report a size
 * that doesn't match the body it serves — so the cap is enforced on the bytes
 * actually read, cancelling the transfer as soon as it's exceeded. `tooLarge`
 * makes the error from the size read by then ("at least 16").
 */
export const readCapped = async (
  stream: ReadableStream<Uint8Array>,
  limit: number,
  tooLarge: (size: string) => FilesError
): Promise<Uint8Array> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    // eslint-disable-next-line no-await-in-loop -- single stream reader; chunks arrive sequentially.
    const { done, value } = await reader.read();

    if (done) {
      break;
    }

    total += value.byteLength;

    if (total > limit) {
      break;
    }

    chunks.push(value);
  }

  if (total > limit) {
    // Stop the transfer so the rest of the body is never pulled.
    try {
      await reader.cancel();
    } catch {
      // Best-effort cleanup — the size error is what matters.
    }

    throw tooLarge(`at least ${total}`);
  }

  const out = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }

  return out;
};
