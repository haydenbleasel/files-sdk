import { abortError } from "./retry.js";

/**
 * Read the first `n` bytes off a stream and return them alongside a body that
 * replays the buffered prefix and then continues from where we stopped — so
 * whoever reads it still gets the full, original byte sequence, in one pass,
 * never buffered whole. Aborting `signal` while the prefix is still arriving cancels
 * the source and rejects.
 */
export const peekStream = async (
  stream: ReadableStream<Uint8Array>,
  n: number,
  signal: AbortSignal | undefined
): Promise<{ head: Uint8Array; body: ReadableStream<Uint8Array> }> => {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let ended = false;

  const onAbort = async () => {
    try {
      await reader.cancel(signal?.reason);
    } catch {
      // The abort, not a failure cancelling the source, is what the caller sees.
    }
  };

  signal?.addEventListener("abort", onAbort, { once: true });

  if (signal?.aborted) {
    onAbort();
  }

  try {
    while (total < n) {
      // eslint-disable-next-line no-await-in-loop -- single stream reader; chunks arrive sequentially until we have n bytes.
      const { done, value } = await reader.read();

      // Cancelling settles a pending read as `done`, so check the signal first
      // or a cut-off prefix would pass as the whole body.
      if (signal?.aborted) {
        throw abortError(signal.reason);
      }

      if (done) {
        ended = true;
        break;
      }

      if (value) {
        chunks.push(value);
        total += value.byteLength;
      }
    }
  } finally {
    signal?.removeEventListener("abort", onAbort);
  }

  const buffered = new Uint8Array(total);
  let offset = 0;

  for (const chunk of chunks) {
    buffered.set(chunk, offset);
    offset += chunk.byteLength;
  }

  const body = new ReadableStream<Uint8Array>({
    cancel(reason) {
      return reader.cancel(reason);
    },
    async pull(controller) {
      const { done, value } = await reader.read();

      if (done) {
        controller.close();

        return;
      }

      if (value) {
        controller.enqueue(value);
      }
    },
    start(controller) {
      if (buffered.byteLength > 0) {
        controller.enqueue(buffered);
      }

      if (ended) {
        controller.close();
      }
    },
  });

  return { body, head: buffered.subarray(0, Math.min(n, total)) };
};
