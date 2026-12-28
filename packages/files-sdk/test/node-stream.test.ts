import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";

import {
  holdErrors,
  toNodeReadable,
  toWebStream,
} from "../src/internal/node-stream.js";

const ignoreError = (): void => {
  // The failure is asserted through the web stream instead.
};

describe("toWebStream", () => {
  test("reads a live stream", async () => {
    const web = toWebStream(Readable.from([Buffer.from("hello")]));

    expect(await new Response(web).text()).toBe("hello");
  });

  test("surfaces the failure of a stream that broke before it was read", async () => {
    const pass = new PassThrough();
    pass.on("error", ignoreError);
    pass.destroy(new Error("connection reset"));
    await Bun.sleep(5);

    await expect(toWebStream(pass).getReader().read()).rejects.toThrow(
      "connection reset"
    );
  });

  test("errors for a stream destroyed without a reason before it was read", async () => {
    const pass = new PassThrough();
    pass.write("partial");
    pass.destroy();
    await Bun.sleep(5);

    await expect(toWebStream(pass).getReader().read()).rejects.toThrow(
      "stream closed before it was read"
    );
  });
});

describe("holdErrors", () => {
  test("a stream that breaks before it's read doesn't end the process", async () => {
    // Without a listener, the `error` event is an uncaught exception, which
    // fails this test from outside it.
    const pass = holdErrors(new PassThrough());
    pass.destroy(new Error("connection reset"));
    await Bun.sleep(5);

    await expect(toWebStream(pass).getReader().read()).rejects.toThrow(
      "connection reset"
    );
  });
});

const stalled = (cancelled: (reason: unknown) => void) =>
  new ReadableStream<Uint8Array>({ cancel: cancelled });

describe("toNodeReadable", () => {
  test("an abort cancels the source and fails the reader", async () => {
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<unknown>();

    const readable = toNodeReadable(
      stalled(cancelled.resolve),
      controller.signal
    );

    const failed = once(readable, "error");
    controller.abort();
    await cancelled.promise;
    expect(await failed).toMatchObject([{ name: "AbortError" }]);
  });

  test("an abort nobody is listening for yet doesn't end the process", async () => {
    // Without a listener, the `error` event is an uncaught exception, which
    // fails this test from outside it.
    const cancelled = Promise.withResolvers<unknown>();

    const readable = toNodeReadable(
      stalled(cancelled.resolve),
      AbortSignal.abort()
    );

    await cancelled.promise;
    await Bun.sleep(0);

    // A client that starts reading afterwards still hears about it.
    const read = async () => {
      for await (const chunk of readable) {
        expect(chunk).toBeUndefined();
      }
    };

    await expect(read()).rejects.toMatchObject({ name: "AbortError" });
  });
});
