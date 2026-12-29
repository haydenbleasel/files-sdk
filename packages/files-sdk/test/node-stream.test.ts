import { describe, expect, test } from "bun:test";
import { once } from "node:events";
import { PassThrough, Readable } from "node:stream";

import {
  bufferBody,
  holdErrors,
  toNodeReadable,
  toWebStream,
  withMetadata,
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

  // Node hands a chunk that still arrives to the web stream, which has closed
  // by then: an uncaught exception that ends the process. Bun drops it, so
  // count the chunks instead.
  test.each<
    [string, (web: ReadableStream<Uint8Array>, pass: PassThrough) => unknown]
  >([
    ["is cancelled", (web) => web.cancel()],
    [
      "is cancelled while it is read",
      (web) => {
        const reader = web.getReader();
        void reader.read();

        return reader.cancel();
      },
    ],
    // How node-fetch reports an abort: nothing is destroyed.
    [
      "fails",
      (_web, pass) => pass.emit("error", new Error("The user aborted")),
    ],
  ])("sends nothing on once it %s", async (_when, end) => {
    const pass = holdErrors(new PassThrough()) as PassThrough;
    pass.write("one");
    pass.write("two");

    const web = toWebStream(pass);
    let late = 0;

    pass.on("data", () => {
      late += 1;
    });

    // The web stream has asked for data, which flows on the next tick.
    await Promise.resolve();
    await end(web, pass);
    await Bun.sleep(5);

    expect(late).toBe(0);
    expect(pass.destroyed).toBe(true);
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

const bodyOf = ({ body }: { body: Readable | ReadableStream<Uint8Array> }) =>
  body;

describe("withMetadata", () => {
  test("hands back both halves, with the body still open", async () => {
    const opened = { body: new PassThrough() };

    expect(
      await withMetadata(
        Promise.resolve("meta"),
        Promise.resolve(opened),
        bodyOf
      )
    ).toEqual(["meta", opened]);
    expect(opened.body.destroyed).toBe(false);
  });

  test.each([
    ["before", "Node"],
    ["after", "Node"],
    ["before", "web"],
    ["after", "web"],
  ])(
    "closes a body that opens %s the metadata fails (%s stream)",
    async (when, kind) => {
      const closed = Promise.withResolvers<unknown>();

      const body =
        kind === "web"
          ? stalled(closed.resolve)
          : new PassThrough().on("close", () => closed.resolve(null));

      const metadata = Promise.withResolvers<string>();
      const opening = Promise.withResolvers<{ body: typeof body }>();
      const both = withMetadata(metadata.promise, opening.promise, bodyOf);

      if (when === "before") {
        opening.resolve({ body });
        await Bun.sleep(1);
      }

      metadata.reject(new Error("throttled"));
      await expect(both).rejects.toThrow("throttled");
      opening.resolve({ body });
      await closed.promise;
    }
  );

  test("reports the failure of a body that never opened", async () => {
    await expect(
      withMetadata(
        Promise.resolve("meta"),
        Promise.reject(new Error("content failed")),
        bodyOf
      )
    ).rejects.toThrow("content failed");
  });
});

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

describe("bufferBody", () => {
  test("gives every kind of body as one Buffer", async () => {
    const bytes = new TextEncoder().encode("héllo");

    for (const [body, contentType] of [
      ["héllo", "text/plain; charset=utf-8"],
      [bytes, "application/octet-stream"],
      [bytes.buffer, "application/octet-stream"],
      [new DataView(bytes.buffer), "application/octet-stream"],
      [new Blob([bytes], { type: "image/png" }), "image/png"],
      [new Blob([bytes]).stream(), "application/octet-stream"],
    ] as const) {
      // eslint-disable-next-line no-await-in-loop -- one body at a time
      const buffered = await bufferBody(body, undefined, undefined);
      expect(Buffer.isBuffer(buffered.data)).toBe(true);
      expect(buffered.data.toString()).toBe("héllo");
      expect(buffered.contentType).toBe(contentType);
    }
  });

  test("the caller's content type wins, and the bytes aren't copied", async () => {
    const whole = new Uint8Array([1, 2, 3, 4]);

    const { contentType, data } = await bufferBody(
      whole.subarray(1, 3),
      "image/png",
      undefined
    );

    expect(contentType).toBe("image/png");
    expect([...data]).toEqual([2, 3]);
    expect(data.buffer).toBe(whole.buffer);
  });

  test("an abort stops reading a stream", async () => {
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<unknown>();

    const buffered = bufferBody(
      stalled(cancelled.resolve),
      undefined,
      controller.signal
    );

    controller.abort();
    await expect(buffered).rejects.toMatchObject({ aborted: true });
    await cancelled.promise;
  });
});
