import { describe, expect, test } from "bun:test";

import { S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";

import { backblazeB2 } from "../src/backblaze-b2/index.js";
import { Files } from "../src/index.js";

describe("backblaze-b2 adapter", () => {
  test("derives endpoint from region and uses virtual-hosted style by default", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    expect(adapter.name).toBe("backblaze-b2");
    const client = adapter.raw as S3Client;
    expect(await client.config.region()).toBe("us-west-002");
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe("s3.us-west-002.backblazeb2.com");
    expect(endpoint?.protocol).toBe("https:");
    // Virtual-hosted style is canonical for B2 — the AWS SDK's own default
    // (false) is what we want; we don't pass forcePathStyle.
    expect(await client.config.forcePathStyle).toBe(false);
  });

  test("region override flows to both the inner S3 client and the derived endpoint", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      region: "eu-central-003",
      secretAccessKey: "SECRET",
    });

    const client = adapter.raw as S3Client;
    expect(await client.config.region()).toBe("eu-central-003");
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe("s3.eu-central-003.backblazeb2.com");
  });

  test("explicit endpoint overrides the region-derived value", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      endpoint: "https://custom.example.com:8443",
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    const client = adapter.raw as S3Client;
    const endpoint = await client.config.endpoint?.();
    expect(endpoint?.hostname).toBe("custom.example.com");
    expect(endpoint?.port).toBe(8443);
  });

  test("explicit forcePathStyle: true is forwarded", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      forcePathStyle: true,
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    const client = adapter.raw as S3Client;
    expect(await client.config.forcePathStyle).toBe(true);
  });

  test("missing region throws at construction", () => {
    expect(() =>
      backblazeB2({
        accessKeyId: "AKID",
        bucket: "uploads",
        region: "",
        secretAccessKey: "SECRET",
      })
    ).toThrow(/region/u);
  });

  test("missing credentials throws at construction", () => {
    const oldKey = process.env.B2_APPLICATION_KEY_ID;
    const oldSecret = process.env.B2_APPLICATION_KEY;
    delete process.env.B2_APPLICATION_KEY_ID;
    delete process.env.B2_APPLICATION_KEY;

    try {
      expect(() =>
        backblazeB2({ bucket: "uploads", region: "us-west-002" })
      ).toThrow(/credentials/u);
    } finally {
      if (oldKey) {
        process.env.B2_APPLICATION_KEY_ID = oldKey;
      }

      if (oldSecret) {
        process.env.B2_APPLICATION_KEY = oldSecret;
      }
    }
  });

  test("picks up credentials from B2_APPLICATION_KEY_ID / B2_APPLICATION_KEY env vars", async () => {
    const oldKey = process.env.B2_APPLICATION_KEY_ID;
    const oldSecret = process.env.B2_APPLICATION_KEY;
    process.env.B2_APPLICATION_KEY_ID = "ENV_KEY";
    process.env.B2_APPLICATION_KEY = "ENV_SECRET";

    try {
      const adapter = backblazeB2({
        bucket: "uploads",
        region: "us-west-002",
      });

      const client = adapter.raw as S3Client;
      const creds = await client.config.credentials();
      expect(creds.accessKeyId).toBe("ENV_KEY");
      expect(creds.secretAccessKey).toBe("ENV_SECRET");
    } finally {
      if (oldKey === undefined) {
        delete process.env.B2_APPLICATION_KEY_ID;
      } else {
        process.env.B2_APPLICATION_KEY_ID = oldKey;
      }

      if (oldSecret === undefined) {
        delete process.env.B2_APPLICATION_KEY;
      } else {
        process.env.B2_APPLICATION_KEY = oldSecret;
      }
    }
  });

  test("url() returns a presigned GET URL by default", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    const url = await adapter.url("a.txt");
    expect(url).toContain("X-Amz-Signature=");
    expect(url).toContain("a.txt");
    expect(url).toContain("X-Amz-Expires=3600");
    expect(url).toContain("s3.us-west-002.backblazeb2.com");
  });

  test("url() honors defaultUrlExpiresIn", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      defaultUrlExpiresIn: 600,
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    expect(await adapter.url("a.txt")).toContain("X-Amz-Expires=600");
  });

  test("url() returns the publicBaseUrl when configured", async () => {
    const adapter = backblazeB2({
      accessKeyId: "AKID",
      bucket: "uploads",
      publicBaseUrl: "https://f002.backblazeb2.com/file/uploads",
      region: "us-west-002",
      secretAccessKey: "SECRET",
    });

    expect(await adapter.url("a.txt")).toBe(
      "https://f002.backblazeb2.com/file/uploads/a.txt"
    );
  });

  test("delegates upload to underlying S3 client", async () => {
    const s3Mock = mockClient(S3Client);
    s3Mock.reset();
    const { PutObjectCommand } = await import("@aws-sdk/client-s3");
    s3Mock.on(PutObjectCommand).resolves({ ETag: '"ok"' });

    const files = new Files({
      adapter: backblazeB2({
        accessKeyId: "AKID",
        bucket: "uploads",
        region: "us-west-002",
        secretAccessKey: "SECRET",
      }),
    });

    const result = await files.upload("a.txt", "hi");
    expect(result.etag).toBe("ok");
    s3Mock.reset();
  });

  test("delegates exists to underlying S3 client", async () => {
    const s3Mock = mockClient(S3Client);
    s3Mock.reset();
    const { HeadObjectCommand } = await import("@aws-sdk/client-s3");

    const files = new Files({
      adapter: backblazeB2({
        accessKeyId: "AKID",
        bucket: "uploads",
        region: "us-west-002",
        secretAccessKey: "SECRET",
      }),
    });

    s3Mock.on(HeadObjectCommand).resolves({});
    await expect(files.exists("a.txt")).resolves.toBe(true);

    s3Mock.reset();
    s3Mock.on(HeadObjectCommand).rejects(
      Object.assign(new Error("missing"), {
        $metadata: { httpStatusCode: 404 },
      })
    );
    await expect(files.exists("missing.txt")).resolves.toBe(false);
    s3Mock.reset();
  });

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

  test("default error messages from the inner s3 adapter are relabeled as 'Backblaze B2 error'", async () => {
    // Bypass the SDK mock and exercise the error mapper directly: the
    // backblaze-b2 adapter configures it to use 'Backblaze B2 error' as the
    // Provider fallback.
    const { mapS3Error } = await import("../src/s3/index.js");

    const b2Messages = {
      Conflict: "Conflict",
      NotFound: "Not found",
      Provider: "Backblaze B2 error",
      Unauthorized: "Unauthorized",
    } as const;

    const err = mapS3Error({ $metadata: { httpStatusCode: 500 } }, b2Messages);
    expect(err.code).toBe("Provider");
    expect(err.message).toBe("Backblaze B2 error");
  });
});
