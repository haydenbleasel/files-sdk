import { describe, expect, test } from "bun:test";

import { appwrite } from "../src/appwrite/index.js";
import { cloudinary } from "../src/cloudinary/index.js";
import { convex } from "../src/convex/index.js";
import { Files } from "../src/index.js";
import type { Adapter } from "../src/index.js";
import { uploadthing } from "../src/uploadthing/index.js";

// The adapters the conformance suite doesn't run, which has this check for the
// rest. Each one buffers a stream before it calls its provider, so an upload
// that is still reading never gets as far as a client.
const ADAPTERS: [string, () => Adapter][] = [
  [
    "appwrite",
    () =>
      appwrite({
        bucket: "bucket",
        endpoint: "https://cloud.appwrite.io/v1",
        key: "key",
        projectId: "project",
      }),
  ],
  [
    "cloudinary",
    () =>
      cloudinary({ apiKey: "key", apiSecret: "secret", cloudName: "cloud" }),
  ],
  [
    "convex",
    () =>
      convex({
        ctx: {
          storage: {
            get: () => Promise.resolve(null),
            getUrl: () => Promise.resolve(null),
            store: () => Promise.resolve("id"),
          },
        },
      }),
  ],
  [
    "uploadthing",
    () =>
      uploadthing({
        token: btoa(
          JSON.stringify({ apiKey: "sk_test", appId: "app", regions: ["sea1"] })
        ),
      }),
  ],
];

describe("aborting an upload cancels a stalled source", () => {
  test.each(ADAPTERS)("%s", async (_name, open) => {
    const controller = new AbortController();
    const cancelled = Promise.withResolvers<unknown>();

    const upload = new Files({ adapter: open() }).upload(
      "a.txt",
      new ReadableStream<Uint8Array>({
        cancel: cancelled.resolve,
        start(stream) {
          stream.enqueue(new TextEncoder().encode("partial"));
          setTimeout(() => controller.abort("stop"), 5);
        },
      }),
      { signal: controller.signal }
    );

    await expect(upload).rejects.toMatchObject({ aborted: true });
    expect(
      await Promise.race([
        cancelled.promise,
        Bun.sleep(500).then(() => "left open"),
      ])
    ).toBe("stop");
  });
});
