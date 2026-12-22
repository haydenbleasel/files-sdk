import { describe, expect, test } from "bun:test";
import { PassThrough, Readable } from "node:stream";

import { toWebStream } from "../src/internal/node-stream.js";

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
