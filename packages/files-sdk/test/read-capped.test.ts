import { describe, expect, test } from "bun:test";

import { readCapped } from "../src/internal/ai-tools/read-capped.js";
import { FilesError } from "../src/internal/errors.js";

const tooLarge = (size: string) =>
  new FilesError("Invalid", `${size} bytes is too large`);

const streamOf = (...chunks: number[][]) =>
  new Blob(chunks.map((chunk) => new Uint8Array(chunk))).stream();

describe("internal/ai-tools readCapped", () => {
  test("a body of exactly the limit is returned whole", async () => {
    expect(await readCapped(streamOf([1, 2], [3]), 3, tooLarge)).toEqual(
      new Uint8Array([1, 2, 3])
    );
  });

  test("a failing cancel still reports the size error", async () => {
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error("cancel failed");
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(8));
      },
    });

    await expect(readCapped(stream, 10, tooLarge)).rejects.toThrow(
      "at least 16 bytes is too large"
    );
  });
});
