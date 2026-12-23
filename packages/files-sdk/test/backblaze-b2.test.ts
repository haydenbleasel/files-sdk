import { describe, expect, test } from "bun:test";

import { backblazeB2 } from "../src/backblaze-b2/index.js";
import { Files } from "../src/index.js";

// Everything B2 shares with the other S3-compatible adapters is covered by
// its row in s3-compatible.test.ts.
describe("backblaze-b2 adapter", () => {
  test("signedUpload: no maxSize, since B2 has no browser POST uploads", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    const files = new Files({ adapter });
    expect(files.capabilities.signedUpload).toEqual({
      contentType: true,
      maxExpiresIn: 604_800,
      maxSize: false,
      supported: true,
    });

    // The presigned PUT still works and binds the content type.
    const put = await files.signedUploadUrl("a.png", {
      contentType: "image/png",
      expiresIn: 60,
      minSize: 0,
    });

    expect(put.method).toBe("PUT");
    // maxSize (and a positive minSize) would need the presigned POST that B2
    // refuses, so they fail closed before anything is signed.
    let pending: Promise<unknown> | undefined;
    expect(() => {
      pending = adapter.signedUploadUrl("a.png", {
        expiresIn: 60,
        maxSize: 1024,
      });
    }).not.toThrow();
    await expect(pending).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(
        /^backblaze-b2: `maxSize` is not supported\. Backblaze B2 does not implement the S3 POST Object API/u
      ),
    });
    await expect(
      files.signedUploadUrl("a.png", { expiresIn: 60, minSize: 1 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/`minSize` is not supported/u),
    });
  });
});
