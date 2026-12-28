import { describe, expect, test } from "bun:test";

import { AwsClient } from "aws4fetch";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { s3FetchAdapter } from "../src/internal/s3-fetch.js";
import type { S3FetchAdapterOptions } from "../src/internal/s3-fetch.js";
import { makeFakeS3 } from "./fake-s3-server.js";

const makeAdapter = (
  overrides: Partial<S3FetchAdapterOptions> = {}
): ReturnType<typeof s3FetchAdapter> =>
  s3FetchAdapter({
    accessKeyId: "AKID",
    bucket: "uploads",
    endpoint: "https://acct.r2.cloudflarestorage.com",
    forcePathStyle: true,
    region: "auto",
    secretAccessKey: "SECRET",
    ...overrides,
  });

const withFake = (overrides: Partial<S3FetchAdapterOptions> = {}) => {
  const fake = makeFakeS3();
  const adapter = makeAdapter({ fetch: fake.fetchImpl, ...overrides });

  return { adapter, fake };
};

const erroringBody = (): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.error(new Error("body broke"));
    },
  });

const expectCode = async (
  operation: Promise<unknown>,
  code: FilesError["code"]
): Promise<FilesError> => {
  try {
    await operation;
  } catch (error) {
    expect(error).toBeInstanceOf(FilesError);
    expect((error as FilesError).code).toBe(code);

    return error as FilesError;
  }

  throw new Error(`expected a FilesError with code ${code}`);
};

describe("s3-fetch core — identity", () => {
  test("defaults: name, raw AwsClient, bucket", () => {
    const adapter = makeAdapter();
    expect(adapter.name).toBe("s3-fetch");
    expect(adapter.raw).toBeInstanceOf(AwsClient);
    expect(adapter.bucket).toBe("uploads");
  });

  test("name override and capability flags", () => {
    const adapter = makeAdapter({ name: "r2-http-fetch" });
    expect(adapter.name).toBe("r2-http-fetch");
    expect(adapter.capabilities).toEqual({
      cacheControl: true,
      delimiter: "any",
      // A non-AWS endpoint: no notification format is assumed.
      events: false,
      metadata: true,
      publicUrl: false,
      rangeRead: true,
      serverSideCopy: true,
      // A presigned PUT signs `content-type`; `maxSize` needs a POST policy,
      // which this engine doesn't implement.
      signedUpload: {
        contentType: true,
        maxExpiresIn: 604_800,
        maxSize: false,
        supported: true,
      },
      signedUrl: {
        contentType: true,
        disposition: true,
        expiry: "exact",
        maxExpiresIn: 604_800,
        supported: true,
      },
    });
    expect(new Files({ adapter }).capabilities.resumable).toBe(true);
    expect(adapter.deleteMany).toBeUndefined();
    // No native progress hook: the Files wrapper reports progress itself.
    expect(new Files({ adapter }).capabilities).toMatchObject({
      publicUrl: false,
      resumable: true,
      uploadProgress: false,
    });
  });

  test("publicUrl follows publicBaseUrl", () => {
    const adapter = makeAdapter({ publicBaseUrl: "https://cdn.example.com" });
    expect(adapter.capabilities?.publicUrl).toBe(true);
    expect(new Files({ adapter }).capabilities.publicUrl).toBe(true);
  });
});

describe("s3-fetch core — upload", () => {
  test("uploads a string with SigV4 headers and returns etag/size", async () => {
    const { adapter, fake } = withFake();
    const result = await adapter.upload("notes/hello.txt", "hello world");
    expect(result.key).toBe("notes/hello.txt");
    expect(result.size).toBe(11);
    expect(result.contentType).toBe("text/plain; charset=utf-8");
    expect(result.etag).toBe("etag-1");
    const put = fake.requests[0] as Request;
    expect(put.method).toBe("PUT");
    expect(new URL(put.url).pathname).toBe("/uploads/notes/hello.txt");
    expect(put.headers.get("authorization")).toStartWith(
      "AWS4-HMAC-SHA256 Credential=AKID/"
    );
    // Streaming-friendly signing: the payload is never hashed.
    expect(put.headers.get("x-amz-content-sha256")).toBe("UNSIGNED-PAYLOAD");
  });

  test("uploads metadata and cacheControl as headers", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("a.bin", new Uint8Array([1, 2, 3]), {
      cacheControl: "public, max-age=60",
      contentType: "application/x-thing",
      metadata: { owner: "hayden" },
    });
    const stored = fake.store.get("a.bin");
    expect(stored?.type).toBe("application/x-thing");
    expect(stored?.cacheControl).toBe("public, max-age=60");
    expect(stored?.meta).toEqual({ owner: "hayden" });
  });

  test("buffers Blob and ReadableStream bodies into a single PUT", async () => {
    const { adapter } = withFake();
    const blob = new Blob(["from-blob"], { type: "text/x-blob" });
    const blobResult = await adapter.upload("blob.txt", blob);
    expect(blobResult.size).toBe(9);
    expect(blobResult.contentType).toBe("text/x-blob");
    const stream = new Blob(["from-a-stream"]).stream();
    const streamResult = await adapter.upload("stream.txt", stream);
    expect(streamResult.size).toBe(13);
    const roundTrip = await adapter.download("stream.txt");
    expect(await roundTrip.text()).toBe("from-a-stream");
  });

  test("multipart uploads fail loudly with a permanent error", async () => {
    const { adapter } = withFake();

    const error = await expectCode(
      adapter.upload("big.bin", "x", { multipart: true }),
      "Unsupported"
    );

    expect(error.message).toMatch(/multipart uploads are not supported/u);
    expect(error.message).toMatch(/control: new UploadControl\(\)/u);
    expect(error.permanent).toBe(true);
  });

  test("upload surfaces provider errors mapped by status", async () => {
    const { adapter, fake } = withFake();
    fake.denyAll = true;

    const error = await expectCode(
      adapter.upload("a.txt", "nope"),
      "Unauthorized"
    );

    expect(error.message).toBe("Access Denied");
  });
});

describe("s3-fetch core — download/head/exists/delete", () => {
  test("download returns bytes and header-derived metadata", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("doc.txt", "content here", {
      contentType: "text/markdown",
      metadata: { kind: "doc" },
    });
    const file = await adapter.download("doc.txt");
    expect(await file.text()).toBe("content here");
    expect(file.size).toBe(12);
    expect(file.type).toBe("text/markdown");
    expect(file.etag).toBe("etag-1");
    expect(file.metadata).toEqual({ kind: "doc" });
    expect(typeof file.lastModified).toBe("number");
    expect(fake.requests.at(-1)?.method).toBe("GET");
  });

  test("download as stream yields the raw body stream", async () => {
    const { adapter } = withFake();
    await adapter.upload("s.txt", "streamed");
    const file = await adapter.download("s.txt", { as: "stream" });
    const stream = file.stream();
    expect(stream).toBeInstanceOf(ReadableStream);
    expect(await new Response(stream).text()).toBe("streamed");
  });

  test("download honors byte ranges via the Range header", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("r.txt", "0123456789");

    const slice = await adapter.download("r.txt", {
      range: { end: 5, start: 2 },
    });

    expect(await slice.text()).toBe("2345");
    expect(slice.size).toBe(4);
    expect(fake.requests.at(-1)?.headers.get("range")).toBe("bytes=2-5");
    const openEnded = await adapter.download("r.txt", { range: { start: 7 } });
    expect(await openEnded.text()).toBe("789");
  });

  test("download of a missing key maps NoSuchKey to NotFound", async () => {
    const { adapter } = withFake();
    const error = await expectCode(adapter.download("ghost.txt"), "NotFound");
    expect(error.message).toBe("No such key");
  });

  test("head returns plain metadata without a body transfer", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("h.txt", "head me", { metadata: { a: "b" } });
    const before = fake.requests.length;
    const file = await adapter.head("h.txt");
    expect(file).toEqual({
      contentType: "text/plain; charset=utf-8",
      etag: expect.any(String),
      key: "h.txt",
      lastModified: expect.any(Number),
      metadata: { a: "b" },
      size: 7,
    });
    expect(fake.requests.length).toBe(before + 1);
    expect(fake.requests.at(-1)?.method).toBe("HEAD");
  });

  test("head of a missing key throws NotFound from the status alone", async () => {
    const { adapter } = withFake();
    const error = await expectCode(adapter.head("ghost.txt"), "NotFound");
    // The HEAD 404 has no body; it reads like S3's GetObject NoSuchKey text
    // (and the aws-sdk engine's head()) instead of the generic "Not found".
    expect(error.message).toBe("The specified key does not exist.");
  });

  test("exists returns true/false and rethrows non-NotFound errors", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("e.txt", "x");
    expect(await adapter.exists("e.txt")).toBe(true);
    expect(await adapter.exists("ghost.txt")).toBe(false);
    fake.denyAll = true;
    await expectCode(adapter.exists("e.txt"), "Unauthorized");
  });

  test("delete removes the object and is idempotent", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("d.txt", "bye");
    await adapter.delete("d.txt");
    expect(fake.store.has("d.txt")).toBe(false);
    await adapter.delete("d.txt");
    fake.denyAll = true;
    await expectCode(adapter.delete("d.txt"), "Unauthorized");
  });
});

describe("s3-fetch core — objects stored with a Content-Encoding", () => {
  const text = "hello world ".repeat(20);
  const stored = Bun.gzipSync(text);

  // A real server: only a runtime's own `fetch` decodes the body.
  const withServer = async (
    run: (
      adapter: ReturnType<typeof s3FetchAdapter>,
      bucket: { encoding: string }
    ) => Promise<void>
  ): Promise<void> => {
    const bucket = { encoding: "gzip" };

    const server = Bun.serve({
      fetch(request) {
        const range = /^bytes=(?<from>\d+)-(?<to>\d+)$/u.exec(
          request.headers.get("range") ?? ""
        )?.groups;

        const headers = { "content-encoding": bucket.encoding };

        return range
          ? new Response(
              stored.subarray(Number(range.from), Number(range.to) + 1),
              { headers, status: 206 }
            )
          : new Response(stored, { headers });
      },
      port: 0,
    });

    try {
      await run(
        makeAdapter({ endpoint: `http://localhost:${server.port}` }),
        bucket
      );
    } finally {
      await server.stop(true);
    }
  };

  test("a whole read is decoded, and only a buffered one knows its size", async () => {
    await withServer(async (adapter) => {
      const buffered = await adapter.download("k");
      expect(await buffered.text()).toBe(text);
      expect(buffered.size).toBe(text.length);

      const streamed = await adapter.download("k", { as: "stream" });
      expect(await new Response(streamed.stream()).text()).toBe(text);
      // Not the 30-odd stored bytes `Content-Length` counts.
      expect(streamed.size).toBe(0);
    });
  });

  test("a ranged read is Unsupported, buffered or streamed", async () => {
    await withServer(async (adapter) => {
      for (const range of [
        { end: 9, start: 0 },
        { end: 20, start: 12 },
      ]) {
        for (const as of [undefined, "stream"] as const) {
          // oxlint-disable-next-line eslint/no-await-in-loop -- one refusal checked at a time
          const error = await expectCode(
            adapter.download("k", { ...(as && { as }), range }),
            "Unsupported"
          );

          expect(error.message).toContain('Content-Encoding "gzip"');
        }
      }
    });
  });

  test("a coding fetch doesn't decode changes nothing", async () => {
    await withServer(async (adapter, bucket) => {
      bucket.encoding = "aws-chunked";

      const slice = await adapter.download("k", {
        range: { end: 9, start: 0 },
      });

      expect(slice.size).toBe(10);
      const streamed = await adapter.download("k", { as: "stream" });
      expect(streamed.size).toBe(stored.byteLength);
    });
  });
});

describe("s3-fetch core — copy", () => {
  test("copies server-side with an encoded x-amz-copy-source", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("src dir/from.txt", "copy me", {
      contentType: "text/x-src",
    });
    await adapter.copy("src dir/from.txt", "dst/to.txt");
    expect(fake.store.get("dst/to.txt")?.type).toBe("text/x-src");
    const copyRequest = fake.requests.at(-1) as Request;
    expect(copyRequest.headers.get("x-amz-copy-source")).toBe(
      "/uploads/src%20dir/from.txt"
    );
    const copied = await adapter.download("dst/to.txt");
    expect(await copied.text()).toBe("copy me");
  });

  test("copy of a missing source throws NotFound", async () => {
    const { adapter } = withFake();
    await expectCode(adapter.copy("ghost.txt", "dst.txt"), "NotFound");
  });

  test("copy doesn't report success when the 200's body can't be read", async () => {
    const adapter = makeAdapter({
      fetch: () => Promise.resolve(new Response(erroringBody())),
    });

    await expectCode(adapter.copy("a.txt", "b.txt"), "Provider");
  });

  test("a 200 without a whole CopyObjectResult isn't a copy, so move() keeps the source", async () => {
    for (const body of ["", "<CopyObjectResult><ETag>"]) {
      const fake = makeFakeS3();
      fake.seed("a.txt", "keep me");

      const adapter = makeAdapter({
        fetch: (request) =>
          request.headers.has("x-amz-copy-source")
            ? Promise.resolve(new Response(body))
            : fake.fetchImpl(request),
      });

      const files = new Files({ adapter });
      // oxlint-disable-next-line no-await-in-loop -- each case has its own server
      const error = await expectCode(files.copy("a.txt", "b.txt"), "Provider");
      expect(error.message).toMatch(/CopyObject ended without a result/u);
      // oxlint-disable-next-line no-await-in-loop -- as above
      await expectCode(files.move("a.txt", "b.txt"), "Provider");
      expect(fake.store.has("a.txt")).toBe(true);
    }
  });

  test("copy detects the 200-with-<Error>-body failure mode", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("from.txt", "x");
    fake.failNextCopyWith200 = true;

    const error = await expectCode(
      adapter.copy("from.txt", "to.txt"),
      "Provider"
    );

    expect(error.message).toBe("Copy failed mid-flight");
  });
});

describe("s3-fetch core — list", () => {
  test("lists with prefix, XML-decoded keys, etag, size, lastModified", async () => {
    const { adapter } = withFake();
    await adapter.upload("logs/a&b <1>.txt", "1234");
    await adapter.upload("logs/plain.txt", "56");
    await adapter.upload("other/skip.txt", "x");
    const result = await adapter.list({ prefix: "logs/" });
    expect(result.items.map((item) => item.key)).toEqual([
      "logs/a&b <1>.txt",
      "logs/plain.txt",
    ]);
    const [first] = result.items;
    expect(first?.size).toBe(4);
    expect(first?.etag).toBe("etag-1");
    expect(typeof first?.lastModified).toBe("number");
    expect(result.cursor).toBeUndefined();
    expect(result.prefixes).toBeUndefined();
  });

  test("list infers the content type from the key", async () => {
    const { adapter } = withFake();
    await adapter.upload("docs/report.csv", "a,b");
    await adapter.upload("docs/photo.png", "x");
    await adapter.upload("docs/blob", "y");
    const result = await adapter.list({ prefix: "docs/" });

    const types = Object.fromEntries(
      result.items.map((item) => [item.key, item.contentType])
    );

    expect(types["docs/report.csv"]).toBe("text/csv; charset=utf-8");
    expect(types["docs/photo.png"]).toBe("image/png");
    // No extension to go on, so the generic fallback still applies
    expect(types["docs/blob"]).toBe("application/octet-stream");
  });

  test("list items are plain metadata without a body transfer", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("plain.txt", "no body");
    const before = fake.requests.length;
    const { items } = await adapter.list();
    expect(items).toEqual([
      {
        contentType: "text/plain; charset=utf-8",
        etag: expect.any(String),
        key: "plain.txt",
        lastModified: expect.any(Number),
        size: 7,
      },
    ]);
    // One ListObjectsV2 GET, and no per-item body fetch.
    expect(fake.requests.length).toBe(before + 1);
  });

  test("paginates via continuation tokens", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("p/1.txt", "a");
    await adapter.upload("p/2.txt", "b");
    await adapter.upload("p/3.txt", "c");
    const page1 = await adapter.list({ limit: 2, prefix: "p/" });
    expect(page1.items).toHaveLength(2);
    expect(page1.cursor).toBe("p/2.txt");
    const listRequest = new URL((fake.requests.at(-1) as Request).url);
    expect(listRequest.searchParams.get("max-keys")).toBe("2");
    expect(listRequest.searchParams.get("list-type")).toBe("2");

    const page2 = await adapter.list({
      cursor: page1.cursor as string,
      limit: 2,
      prefix: "p/",
    });

    expect(page2.items.map((item) => item.key)).toEqual(["p/3.txt"]);
    expect(page2.cursor).toBeUndefined();
  });

  test("delimiter folds nested keys into common prefixes", async () => {
    const { adapter, fake } = withFake();
    await adapter.upload("photos/cover.jpg", "x");
    await adapter.upload("photos/2023/a.jpg", "x");
    await adapter.upload("photos/2024/b.jpg", "x");
    const result = await adapter.list({ delimiter: "/", prefix: "photos/" });
    expect(result.items.map((item) => item.key)).toEqual(["photos/cover.jpg"]);
    expect(result.prefixes).toEqual(["photos/2023/", "photos/2024/"]);
    const listRequest = new URL((fake.requests.at(-1) as Request).url);
    expect(listRequest.searchParams.get("delimiter")).toBe("/");
  });

  test("parses numeric entities, skips key-less blocks, defaults missing fields", async () => {
    const xml = [
      `<?xml version="1.0"?><ListBucketResult>`,
      "<IsTruncated>true</IsTruncated>",
      "<NextContinuationToken>tok&amp;1</NextContinuationToken>",
      "<Contents><Key>caf&#233;/&#x41;.txt</Key><Size>7</Size>",
      `<ETag>&quot;abc&quot;</ETag>`,
      "<LastModified>2024-01-02T03:04:05.000Z</LastModified></Contents>",
      "<Contents><Size>9</Size></Contents>",
      "<Contents><Key>bare.txt</Key></Contents>",
      "</ListBucketResult>",
    ].join("");

    const adapter = makeAdapter({
      fetch: () => Promise.resolve(new Response(xml, { status: 200 })),
    });

    const result = await adapter.list();
    expect(result.items.map((item) => item.key)).toEqual([
      "café/A.txt",
      "bare.txt",
    ]);
    expect(result.items[0]?.etag).toBe("abc");
    expect(result.items[0]?.lastModified).toBe(
      Date.parse("2024-01-02T03:04:05.000Z")
    );
    expect(result.items[1]?.size).toBe(0);
    expect(result.items[1]?.etag).toBeUndefined();
    expect(result.cursor).toBe("tok&1");
  });

  test("list surfaces provider errors", async () => {
    const { adapter, fake } = withFake();
    fake.denyAll = true;
    await expectCode(adapter.list(), "Unauthorized");
  });
});

describe("s3-fetch core — url and signedUploadUrl", () => {
  test("url presigns a GET with the default expiry", async () => {
    const adapter = makeAdapter();
    const url = new URL(await adapter.url("docs/report pdf.pdf"));
    expect(url.hostname).toBe("acct.r2.cloudflarestorage.com");
    expect(url.pathname).toBe("/uploads/docs/report%20pdf.pdf");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/u);
    expect(url.searchParams.get("X-Amz-Credential")).toStartWith("AKID/");
  });

  test("url honors expiresIn, defaultUrlExpiresIn, and disposition", async () => {
    const adapter = makeAdapter({ defaultUrlExpiresIn: 120 });
    const byDefault = new URL(await adapter.url("a.txt"));
    expect(byDefault.searchParams.get("X-Amz-Expires")).toBe("120");

    const custom = new URL(
      await adapter.url("a.txt", {
        expiresIn: 60,
        responseContentDisposition: "attachment",
      })
    );

    expect(custom.searchParams.get("X-Amz-Expires")).toBe("60");
    expect(custom.searchParams.get("response-content-disposition")).toBe(
      "attachment"
    );
  });

  test("url signs responseContentType as response-content-type, over publicBaseUrl", async () => {
    const adapter = makeAdapter({ publicBaseUrl: "https://cdn.example.com" });

    const signed = new URL(
      await adapter.url("a.pdf", {
        responseContentDisposition: "inline",
        responseContentType: "application/pdf",
      })
    );

    expect(signed.origin).toBe("https://acct.r2.cloudflarestorage.com");
    expect(signed.searchParams.get("response-content-type")).toBe(
      "application/pdf"
    );
    expect(signed.searchParams.get("response-content-disposition")).toBe(
      "inline"
    );
    expect(signed.searchParams.get("X-Amz-Signature")).toBeTruthy();
  });

  test("publicBaseUrl short-circuits url() unless disposition forces signing", async () => {
    const adapter = makeAdapter({ publicBaseUrl: "https://cdn.example.com/" });
    expect(await adapter.url("img/pic 1.png")).toBe(
      "https://cdn.example.com/img/pic%201.png"
    );

    const signed = await adapter.url("img/pic 1.png", {
      responseContentDisposition: "attachment",
    });

    expect(signed).toContain("X-Amz-Signature=");
  });

  test("an explicit expiresIn signs even with publicBaseUrl configured", async () => {
    const adapter = makeAdapter({ publicBaseUrl: "https://cdn.example.com" });
    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    const signed = new URL(await adapter.url("a.txt", { expiresIn: 90 }));
    expect(signed.origin).toBe("https://acct.r2.cloudflarestorage.com");
    expect(signed.searchParams.get("X-Amz-Expires")).toBe("90");
    expect(signed.searchParams.get("X-Amz-Signature")).toBeTruthy();
  });

  test("virtual-hosted addressing puts the bucket in the hostname", async () => {
    const adapter = s3FetchAdapter({
      accessKeyId: "AKID",
      bucket: "media",
      endpoint: "https://s3.us-east-1.amazonaws.com",
      secretAccessKey: "SECRET",
    });

    const url = new URL(await adapter.url("a.txt"));
    expect(url.hostname).toBe("media.s3.us-east-1.amazonaws.com");
    expect(url.pathname).toBe("/a.txt");
  });

  test("sessionToken rides along as X-Amz-Security-Token", async () => {
    const adapter = makeAdapter({ sessionToken: "TOKEN" });
    const url = new URL(await adapter.url("a.txt"));
    expect(url.searchParams.get("X-Amz-Security-Token")).toBe("TOKEN");
  });

  test("signedUploadUrl presigns a PUT and binds contentType into the signature", async () => {
    const adapter = makeAdapter();

    const upload = await adapter.signedUploadUrl("in/new file.bin", {
      contentType: "image/png",
      expiresIn: 90,
    });

    expect(upload.method).toBe("PUT");

    if (upload.method !== "PUT") {
      throw new Error("expected a PUT upload");
    }

    expect(upload.headers).toEqual({ "Content-Type": "image/png" });
    const url = new URL(upload.url);
    expect(url.pathname).toBe("/uploads/in/new%20file.bin");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("90");
    expect(url.searchParams.get("X-Amz-SignedHeaders")).toContain(
      "content-type"
    );
  });

  test("signedUploadUrl without contentType leaves headers undefined", async () => {
    const adapter = makeAdapter();

    const upload = await adapter.signedUploadUrl("plain.bin", {
      expiresIn: 30,
    });

    if (upload.method !== "PUT") {
      throw new Error("expected a PUT upload");
    }

    expect(upload.headers).toBeUndefined();
    expect(new URL(upload.url).searchParams.get("X-Amz-SignedHeaders")).toBe(
      "host"
    );
  });

  test("url and signedUploadUrl reject expiresIn past the SigV4 one-week cap", async () => {
    const adapter = makeAdapter({ providerLabel: "R2 error" });
    const eightDays = 8 * 24 * 60 * 60;

    const urlError = await expectCode(
      adapter.url("a.txt", { expiresIn: eightDays }),
      "Invalid"
    );

    expect(urlError.message).toMatch(
      /^R2 error: presigned URLs must expire within 604800 seconds/u
    );
    expect(urlError.permanent).toBe(true);
    await expectCode(
      adapter.signedUploadUrl("a.txt", { expiresIn: eightDays }),
      "Invalid"
    );
    // A too-long default fails the same way; exactly one week still signs.
    await expectCode(
      makeAdapter({ defaultUrlExpiresIn: eightDays }).url("a.txt"),
      "Invalid"
    );
    const week = new URL(await adapter.url("a.txt", { expiresIn: 604_800 }));
    expect(week.searchParams.get("X-Amz-Expires")).toBe("604800");
  });

  test("an explicit expiresIn past the SigV4 cap throws even with publicBaseUrl", async () => {
    const adapter = makeAdapter({ publicBaseUrl: "https://cdn.example.com" });
    // A plain url() stays the permanent link, so the cap doesn't apply...
    expect(await adapter.url("a.txt")).toBe("https://cdn.example.com/a.txt");
    // ...but asking for an expiry signs, and the signer enforces the cap.
    await expectCode(
      adapter.url("a.txt", { expiresIn: 10_000_000 }),
      "Invalid"
    );
  });

  test("signedUploadUrl fails closed on maxSize", async () => {
    const adapter = makeAdapter({ providerLabel: "R2 error" });

    const error = await expectCode(
      adapter.signedUploadUrl("a.bin", { expiresIn: 60, maxSize: 1024 }),
      "Unsupported"
    );

    expect(error.message).toMatch(/^R2 error: `maxSize` requires/u);
    expect(error.permanent).toBe(true);
  });

  test("signedUploadUrl fails closed on a positive minSize; minSize 0 still presigns", async () => {
    const adapter = makeAdapter({ providerLabel: "R2 error" });

    const error = await expectCode(
      adapter.signedUploadUrl("a.bin", { expiresIn: 60, minSize: 1 }),
      "Unsupported"
    );

    expect(error.message).toMatch(/^R2 error: `minSize` requires/u);

    const put = await adapter.signedUploadUrl("a.bin", {
      expiresIn: 60,
      minSize: 0,
    });

    expect(put.method).toBe("PUT");
  });
});

describe("s3-fetch core — metadata that can't be a header is Invalid", () => {
  test("non-ASCII values and invalid key names are refused before any request", async () => {
    const { adapter, fake } = withFake();
    const files = new Files({ adapter, retries: 2 });

    // Latin-1 included: fetch sends "é" as one byte while aws4fetch hashes
    // it as two (UTF-8), so the server answers SignatureDoesNotMatch.
    for (const title of ["日本", "café"]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per value, in order
      const error = await expectCode(
        files.upload("a.txt", "hi", { metadata: { title } }),
        "Invalid"
      );

      expect(error.message).toMatch(
        /metadata key "title" can't be sent as an HTTP header.*printable ASCII.*encodeURIComponent/u
      );
    }

    await expectCode(
      adapter.upload("a.txt", "hi", { metadata: { "bad key": "v" } }),
      "Invalid"
    );
    expect(fake.requests).toHaveLength(0);
    // Printable ASCII, such as an encoded value, still goes out as-is.
    await adapter.upload("a.txt", "hi", {
      metadata: { title: encodeURIComponent("café") },
    });
    expect(fake.requests).toHaveLength(1);
    expect(fake.store.get("a.txt")?.meta).toEqual({ title: "caf%C3%A9" });
  });

  test("a contentType or cacheControl that can't be a header is refused before any request", async () => {
    const { adapter, fake } = withFake();

    for (const options of [
      { contentType: "text/plain\r\nx-evil: 1" },
      // fetch doesn't sign Content-Type, so this one used to be stored
      // mangled rather than fail.
      { contentType: "text/é" },
      { cacheControl: "max-age=1 ✓" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal per option, in order
      const error = await expectCode(
        adapter.upload("a.txt", "hi", options),
        "Invalid"
      );

      expect(error.message).toMatch(
        /`(?:contentType|cacheControl)` can't be sent as an HTTP header/u
      );
    }

    await expectCode(
      adapter.signedUploadUrl("a.txt", {
        contentType: "bad\nvalue",
        expiresIn: 60,
      }),
      "Invalid"
    );
    expect(fake.requests).toHaveLength(0);
  });
});

describe("s3-fetch core — AWS endpoint classification", () => {
  test("AWS hosts declare S3 events; lookalikes and other hosts don't", () => {
    for (const endpoint of [
      "https://s3.us-east-1.amazonaws.com",
      "https://S3.CN-NORTH-1.AMAZONAWS.COM.CN",
    ]) {
      expect(makeAdapter({ endpoint }).capabilities?.events).toEqual({
        format: "s3",
      });
    }

    expect(
      makeAdapter({ endpoint: "https://s3.notamazonaws.com" }).capabilities
        ?.events
    ).toBe(false);
  });
});

describe("s3-fetch core — error handling", () => {
  test("network failures map to Provider errors", async () => {
    const adapter = makeAdapter({
      fetch: () => Promise.reject(new TypeError("fetch failed")),
    });

    const error = await expectCode(adapter.download("a.txt"), "Provider");
    expect(error.message).toBe("fetch failed");
  });

  test("PreconditionFailed maps to Conflict", async () => {
    const adapter = makeAdapter({
      fetch: () =>
        Promise.resolve(
          new Response(
            "<Error><Code>PreconditionFailed</Code><Message>changed</Message></Error>",
            { status: 412 }
          )
        ),
    });

    const error = await expectCode(adapter.download("a.txt"), "Conflict");
    expect(error.message).toBe("changed");
  });

  test("unclassified failures fall back to the provider label", async () => {
    const adapter = makeAdapter({
      fetch: () =>
        Promise.resolve(new Response("not xml at all", { status: 500 })),
      providerLabel: "R2 error",
    });

    const error = await expectCode(adapter.download("a.txt"), "Provider");
    expect(error.message).toBe("R2 error");
  });

  test("tolerates unreadable response bodies", async () => {
    let call = 0;

    const responses = [
      // upload: 200 whose body can't be drained still succeeds.
      () =>
        new Response(erroringBody(), {
          headers: { etag: '"e1"' },
          status: 200,
        }),
      // download: 500 whose body can't be read still maps by status.
      () => new Response(erroringBody(), { status: 500 }),
    ];

    const adapter = makeAdapter({
      fetch: () => {
        const respond = responses[call] as () => Response;
        call += 1;

        return Promise.resolve(respond());
      },
    });

    const result = await adapter.upload("a.txt", "x");
    expect(result.etag).toBe("e1");
    await expectCode(adapter.download("a.txt"), "Provider");
  });

  test("download as stream tolerates a bodyless success response", async () => {
    const adapter = makeAdapter({
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    });

    const file = await adapter.download("empty.txt", { as: "stream" });
    expect(await file.text()).toBe("");
  });

  test("invalid last-modified headers are dropped rather than NaN", async () => {
    const adapter = makeAdapter({
      fetch: () =>
        Promise.resolve(
          new Response(null, {
            headers: {
              "content-length": "3",
              "last-modified": "not a date",
            },
            status: 200,
          })
        ),
    });

    const file = await adapter.head("weird.txt");
    expect(file.lastModified).toBeUndefined();
    expect(file.size).toBe(3);
    expect(file.contentType).toBe("application/octet-stream");
  });

  test("falls back to globalThis.fetch when no fetch override is given", async () => {
    const fake = makeFakeS3();
    const original = globalThis.fetch;
    globalThis.fetch = fake.fetchImpl as typeof globalThis.fetch;

    try {
      const adapter = makeAdapter();
      await adapter.upload("global.txt", "via global fetch");
      const file = await adapter.download("global.txt");
      expect(await file.text()).toBe("via global fetch");
    } finally {
      globalThis.fetch = original;
    }
  });
});

describe("s3-fetch core — dot-segment keys fail closed", () => {
  // WHATWG URL (inside aws4fetch and fetch) collapses `.`/`..` path segments
  // before signing, so such keys would silently target a different key — the
  // adapter refuses them instead.
  test("upload with a `..` segment rejects permanently", async () => {
    const { adapter, fake } = withFake();

    const error = await expectCode(
      adapter.upload("a/../b.txt", "x"),
      "Invalid"
    );

    expect(error.permanent).toBe(true);
    expect(error.message).toMatch(/cannot address/u);
    expect(fake.requests.length).toBe(0);
  });

  test("url with a `.` segment rejects", async () => {
    const { adapter } = withFake();
    const error = await expectCode(adapter.url("./x.txt"), "Invalid");
    expect(error.message).toMatch(/aws-sdk client/u);
  });

  test("copy refuses dot segments in the source key", async () => {
    const { adapter, fake } = withFake();
    await expectCode(adapter.copy("../evil.txt", "safe.txt"), "Invalid");
    expect(fake.requests.length).toBe(0);
  });
});

describe("s3-fetch core — post-dispatch failures map to FilesError", () => {
  test("a download body dying mid-read maps to Provider", async () => {
    const adapter = makeAdapter({
      fetch: () =>
        Promise.resolve(new Response(erroringBody(), { status: 200 })),
    });

    const error = await expectCode(adapter.download("a.txt"), "Provider");
    expect(error.message).toBe("body broke");
  });

  test("a list body dying mid-read maps to Provider", async () => {
    const adapter = makeAdapter({
      fetch: () =>
        Promise.resolve(new Response(erroringBody(), { status: 200 })),
    });

    await expectCode(adapter.list(), "Provider");
  });

  test("signing failures in presign map to Provider", async () => {
    const { adapter } = withFake();
    adapter.raw.sign = () => Promise.reject(new TypeError("signer broke"));

    const error = await expectCode(
      adapter.signedUploadUrl("a.txt", { expiresIn: 60 }),
      "Provider"
    );

    expect(error.message).toBe("signer broke");
  });
});

const xmlError = (body: string, status: number) => () =>
  Promise.resolve(
    new Response(body, {
      headers: { "content-type": "application/xml" },
      status,
    })
  );

describe("s3-fetch core — NoSuchBucket addressing hint (#155)", () => {
  test("virtual-hosted NoSuchBucket points at forcePathStyle", async () => {
    // A service without per-bucket DNS reads the key's first folder as the
    // bucket — the fake models exactly that by matching on the path alone.
    const fake = makeFakeS3();

    const adapter = s3FetchAdapter({
      accessKeyId: "AKID",
      bucket: "uploads",
      endpoint: "https://minio.example.com",
      fetch: fake.fetchImpl,
      secretAccessKey: "SECRET",
    });

    const error = await expectCode(
      adapter.upload("org/a.txt", "hi"),
      "NotFound"
    );

    expect(error.message).toStartWith("No such bucket");
    expect(error.message).toContain("`forcePathStyle: true`");
  });

  test("path-style NoSuchBucket is a real missing bucket — no hint", async () => {
    const fake = makeFakeS3("other-bucket");
    const adapter = makeAdapter({ fetch: fake.fetchImpl });
    const error = await expectCode(adapter.upload("a.txt", "hi"), "NotFound");
    expect(error.message).toBe("No such bucket");
  });

  test("other codes under virtual-hosted addressing are untouched", async () => {
    const adapter = s3FetchAdapter({
      accessKeyId: "AKID",
      bucket: "uploads",
      endpoint: "https://s3.example.com",
      fetch: xmlError(
        "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>",
        404
      ),
      secretAccessKey: "SECRET",
    });

    const error = await expectCode(adapter.download("a.txt"), "NotFound");
    expect(error.message).toBe("No such key");
  });

  test("a Message without a Code passes through verbatim", async () => {
    const adapter = s3FetchAdapter({
      accessKeyId: "AKID",
      bucket: "uploads",
      endpoint: "https://s3.example.com",
      fetch: xmlError("<Error><Message>boom</Message></Error>", 500),
      secretAccessKey: "SECRET",
    });

    const error = await expectCode(adapter.download("a.txt"), "Provider");
    expect(error.message).toBe("boom");
  });
});

describe("s3-fetch core — error classification", () => {
  test("an expired or invalid session token (HTTP 400) is Unauthorized, not retried", async () => {
    for (const code of ["ExpiredToken", "InvalidToken"]) {
      let calls = 0;

      const adapter = makeAdapter({
        fetch: () => {
          calls += 1;

          return xmlError(
            `<Error><Code>${code}</Code><Message>The provided token has expired.</Message></Error>`,
            400
          )();
        },
      });

      // oxlint-disable-next-line no-await-in-loop -- one code at a time
      await expectCode(
        new Files({ adapter, retries: 3 }).list(),
        "Unauthorized"
      );
      expect(calls).toBe(1);
    }
  });

  test("a range past the end of the object (416 InvalidRange) is Invalid, and not retried", async () => {
    let calls = 0;

    const adapter = makeAdapter({
      fetch: () => {
        calls += 1;

        return xmlError(
          "<Error><Code>InvalidRange</Code><Message>The requested range is not satisfiable</Message></Error>",
          416
        )();
      },
    });

    const error = await expectCode(
      new Files({ adapter, retries: 3 }).download("small.txt", {
        range: { start: 10 },
      }),
      "Invalid"
    );

    expect(error.permanent).toBe(true);
    expect(error.message).toBe("The requested range is not satisfiable");
    expect(calls).toBe(1);

    // A bodyless 416 is classified by status.
    const bare = makeAdapter({
      fetch: () => Promise.resolve(new Response(null, { status: 416 })),
      providerLabel: "R2 error",
    });

    const bareError = await expectCode(
      bare.download("small.txt", { range: { start: 10 } }),
      "Invalid"
    );

    expect(bareError).toMatchObject({
      message: "range starts past the end of the object",
      permanent: true,
    });
  });
});

describe("s3-fetch core — presigned URL lifetimes", () => {
  test("a zero, negative, fractional, or NaN expiresIn is refused, per call or as the default", async () => {
    const adapter = makeAdapter();

    for (const expiresIn of [0, -5, 1.5, Number.NaN]) {
      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      const error = await expectCode(
        adapter.url("a.txt", { expiresIn }),
        "Invalid"
      );

      expect(error.message).toMatch(
        /^S3 error: a presigned URL's expiry must be a whole number of seconds, at least 1/u
      );
      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      await expectCode(
        makeAdapter({ defaultUrlExpiresIn: expiresIn }).url("a.txt"),
        "Invalid"
      );
      // oxlint-disable-next-line no-await-in-loop -- one value at a time
      await expectCode(
        adapter.signedUploadUrl("a.txt", { expiresIn }),
        "Invalid"
      );
    }

    const url = new URL(await adapter.url("a.txt", { expiresIn: 1 }));
    expect(url.searchParams.get("X-Amz-Expires")).toBe("1");
  });
});

interface RecordedRequest {
  body: string;
  headers: Headers;
  method: string;
  url: URL;
}

/** Which step of a multipart copy a request is. */
const multipartCopyStep = (request: Request, url: URL) => {
  if (request.method === "HEAD") {
    return "head";
  }

  if (request.method === "DELETE") {
    return "abort";
  }

  if (request.method === "POST") {
    return url.searchParams.has("uploads") ? "create" : "complete";
  }

  return url.searchParams.has("partNumber") ? "part" : "copy";
};

/** The recorded requests with `method` (and query parameter `param`). */
const steps = (requests: RecordedRequest[], method: string, param?: string) =>
  requests.filter(
    (request) =>
      request.method === method &&
      (param === undefined || request.url.searchParams.has(param))
  );

describe("s3-fetch core — copies over CopyObject's 5 GiB ceiling", () => {
  const GIB = 1024 * 1024 * 1024;
  const PART = 512 * 1024 * 1024;

  /**
   * A scripted S3 endpoint for the multipart copy: CopyObject refuses the
   * oversized source, then HEAD / CreateMultipartUpload / UploadPartCopy /
   * CompleteMultipartUpload / AbortMultipartUpload answer from `overrides`
   * or the defaults below.
   */
  const scripted = (
    overrides: Partial<
      Record<
        "abort" | "complete" | "copy" | "create" | "head" | "part",
        (request: Request) => Response | Promise<Response>
      >
    > = {}
  ) => {
    const requests: RecordedRequest[] = [];

    const defaults = {
      abort: () => new Response(null, { status: 204 }),
      complete: () =>
        new Response(
          "<CompleteMultipartUploadResult><ETag>&quot;done&quot;</ETag></CompleteMultipartUploadResult>"
        ),
      copy: () =>
        new Response(
          "<Error><Code>InvalidRequest</Code><Message>The specified copy source is larger than the maximum allowable size for a copy source: 5368709120</Message></Error>",
          { status: 400 }
        ),
      create: () =>
        new Response(
          "<InitiateMultipartUploadResult><UploadId>up&amp;1</UploadId></InitiateMultipartUploadResult>"
        ),
      head: () =>
        new Response(null, {
          headers: {
            "cache-control": "max-age=60",
            "content-disposition": 'attachment; filename="v.mp4"',
            "content-length": String(6 * GIB + 1),
            "content-type": "video/mp4",
            etag: '"src-etag"',
            "x-amz-meta-owner": "ana",
            "x-amz-request-id": "not-copied",
          },
          status: 200,
        }),
      part: (request: Request) => {
        const partNumber = new URL(request.url).searchParams.get("partNumber");

        return new Response(
          `<CopyPartResult><ETag>&quot;part-${partNumber}&quot;</ETag></CopyPartResult>`
        );
      },
    };

    const fetchImpl = async (request: Request): Promise<Response> => {
      const url = new URL(request.url);
      requests.push({
        body: await request.clone().text(),
        headers: request.headers,
        method: request.method,
        url,
      });
      const step = multipartCopyStep(request, url);

      return (overrides[step] ?? defaults[step])(request);
    };

    return { fetchImpl, requests };
  };

  test("copy() falls back to a server-side multipart copy that carries the source's headers", async () => {
    const { fetchImpl, requests } = scripted();

    const adapter = makeAdapter({
      endpoint: "https://s3.us-east-1.amazonaws.com",
      fetch: fetchImpl,
    });

    await new Files({ adapter }).copy("big video.mp4", "copy.mp4");

    const [create] = steps(requests, "POST", "uploads");
    expect(create?.url.pathname).toBe("/uploads/copy.mp4");
    expect(create?.headers.get("cache-control")).toBe("max-age=60");
    expect(create?.headers.get("content-disposition")).toBe(
      'attachment; filename="v.mp4"'
    );
    expect(create?.headers.get("content-type")).toBe("video/mp4");
    expect(create?.headers.get("x-amz-meta-owner")).toBe("ana");
    expect(create?.headers.get("x-amz-request-id")).toBeNull();

    const parts = steps(requests, "PUT", "partNumber");
    // 6 GiB + 1 byte in 512 MiB parts: 12 full parts and a 1-byte tail.
    expect(parts).toHaveLength(13);
    expect(parts[0]?.url.searchParams.get("uploadId")).toBe("up&1");
    expect(parts[0]?.headers.get("x-amz-copy-source")).toBe(
      "/uploads/big%20video.mp4"
    );
    expect(parts[0]?.headers.get("x-amz-copy-source-range")).toBe(
      `bytes=0-${PART - 1}`
    );
    // AWS: pinned to the HEAD's ETag, so a mid-copy overwrite can't splice.
    expect(parts[0]?.headers.get("x-amz-copy-source-if-match")).toBe(
      '"src-etag"'
    );
    expect(parts[12]?.headers.get("x-amz-copy-source-range")).toBe(
      `bytes=${6 * GIB}-${6 * GIB}`
    );

    const [complete] = steps(requests, "POST", "uploadId");
    expect(complete?.headers.get("content-type")).toBe("application/xml");
    expect(complete?.body).toStartWith(
      "<CompleteMultipartUpload><Part><PartNumber>1</PartNumber><ETag>&quot;part-1&quot;</ETag></Part>"
    );
    expect(complete?.body).toContain(
      "<Part><PartNumber>13</PartNumber><ETag>&quot;part-13&quot;</ETag></Part></CompleteMultipartUpload>"
    );
    expect(steps(requests, "DELETE")).toHaveLength(0);
  });

  test("an S3-compatible endpoint copies without the ETag pin", async () => {
    const { fetchImpl, requests } = scripted({
      head: () =>
        new Response(null, {
          headers: { "content-length": String(5 * GIB + 1) },
        }),
    });

    await makeAdapter({ fetch: fetchImpl }).copy("a", "b");
    const parts = steps(requests, "PUT", "partNumber");
    expect(parts).toHaveLength(11);
    expect(parts[0]?.headers.get("x-amz-copy-source-if-match")).toBeNull();
  });

  test("the caller's signal rides every step of the multipart copy", async () => {
    const { fetchImpl, requests } = scripted({
      head: () =>
        new Response(null, {
          headers: { "content-length": String(5 * GIB + 1) },
        }),
    });

    const signals: AbortSignal[] = [];
    const controller = new AbortController();
    await makeAdapter({
      fetch: (request: Request) => {
        signals.push(request.signal);

        return fetchImpl(request);
      },
    }).copy("a", "b", { signal: controller.signal });

    const multipartSteps = requests
      .map((request, index) => ({ request, signal: signals[index] }))
      .filter(
        ({ request }) =>
          request.url.searchParams.has("uploads") ||
          request.url.searchParams.has("uploadId")
      );

    // CreateMultipartUpload, 11 part copies, CompleteMultipartUpload.
    expect(multipartSteps).toHaveLength(13);
    controller.abort();
    expect(multipartSteps.every(({ signal }) => signal?.aborted)).toBe(true);
  });

  test("a failed part copy aborts the upload and surfaces the part's error", async () => {
    const { fetchImpl, requests } = scripted({
      // An abort that fails too doesn't mask the copy's own failure.
      abort: () => Promise.reject(new TypeError("abort failed")),
      part: () =>
        new Response(
          "<Error><Code>PreconditionFailed</Code><Message>At least one of the preconditions failed</Message></Error>",
          { status: 412 }
        ),
    });

    await expectCode(
      makeAdapter({ fetch: fetchImpl }).copy("a", "b"),
      "Conflict"
    );
    const [abort] = steps(requests, "DELETE");
    expect(abort?.url.pathname).toBe("/uploads/b");
    expect(abort?.url.searchParams.get("uploadId")).toBe("up&1");
    expect(steps(requests, "POST", "uploadId")).toHaveLength(0);
  });

  test("a late <Error> in a 200 from CompleteMultipartUpload fails the copy and aborts", async () => {
    const { fetchImpl, requests } = scripted({
      complete: () =>
        new Response(
          "<Error><Code>InternalError</Code><Message>complete failed</Message></Error>"
        ),
    });

    const error = await expectCode(
      makeAdapter({ fetch: fetchImpl }).copy("a", "b"),
      "Provider"
    );

    expect(error.message).toBe("complete failed");
    expect(steps(requests, "DELETE")).toHaveLength(1);
  });

  test("a part result without an ETag fails the copy", async () => {
    const { fetchImpl } = scripted({
      part: () => new Response("<CopyPartResult></CopyPartResult>"),
    });

    const error = await expectCode(
      makeAdapter({ fetch: fetchImpl }).copy("a", "b"),
      "Provider"
    );

    expect(error.message).toMatch(
      /UploadPartCopy returned no ETag for part 1/u
    );
  });

  test("a CreateMultipartUpload failure or missing UploadId is reported", async () => {
    const denied = scripted({
      create: () =>
        new Response(
          "<Error><Code>AccessDenied</Code><Message>Access Denied</Message></Error>",
          { status: 403 }
        ),
    });

    await expectCode(
      makeAdapter({ fetch: denied.fetchImpl }).copy("a", "b"),
      "Unauthorized"
    );

    const empty = scripted({
      create: () => new Response("<InitiateMultipartUploadResult/>"),
    });

    const error = await expectCode(
      makeAdapter({ fetch: empty.fetchImpl }).copy("a", "b"),
      "Provider"
    );

    expect(error.message).toMatch(/returned no UploadId/u);
    expect(steps(empty.requests, "PUT", "partNumber")).toHaveLength(0);
  });

  test("a refusal that isn't about size keeps the original error", async () => {
    // A small source: the 400 was about something else.
    const small = scripted({
      head: () => new Response(null, { headers: { "content-length": "10" } }),
    });

    const error = await expectCode(
      makeAdapter({ fetch: small.fetchImpl }).copy("a", "b"),
      "Provider"
    );

    expect(error.message).toMatch(/larger than the maximum/u);

    // A source that can't be read, or reports no length: same.
    const unreadable = scripted({
      head: () => new Response(null, { status: 403 }),
    });

    await expectCode(
      makeAdapter({ fetch: unreadable.fetchImpl }).copy("a", "b"),
      "Provider"
    );
    const lengthless = scripted({ head: () => new Response(null) });
    await expectCode(
      makeAdapter({ fetch: lengthless.fetchImpl }).copy("a", "b"),
      "Provider"
    );

    // Any other failure skips the HEAD entirely.
    const missing = scripted({
      copy: () =>
        new Response(
          "<Error><Code>NoSuchKey</Code><Message>No such key</Message></Error>",
          { status: 404 }
        ),
    });

    await expectCode(
      makeAdapter({ fetch: missing.fetchImpl }).copy("a", "b"),
      "NotFound"
    );
    expect(steps(missing.requests, "HEAD")).toHaveLength(0);

    for (const { requests } of [small, unreadable, lengthless, missing]) {
      expect(steps(requests, "POST", "uploads")).toHaveLength(0);
    }
  });
});

/** `size` bytes in which no two parts are alike. */
const bytesOf = (size: number): Uint8Array =>
  Uint8Array.from({ length: size }, (_, index) => (index / 4099) % 256);

/** The part numbers of the UploadPart requests, sorted. */
const partNumbers = (requests: Request[]): number[] =>
  requests
    .flatMap(({ method, url }) => {
      const part = new URL(url).searchParams.get("partNumber");

      return method === "PUT" && part ? [Number(part)] : [];
    })
    .toSorted((a, b) => a - b);

const driverFor = (
  adapter: ReturnType<typeof makeAdapter>,
  ...args: Parameters<NonNullable<typeof adapter.resumableUpload>>
) => {
  const driver = adapter.resumableUpload?.(...args);

  if (driver?.mode !== "parts") {
    throw new Error("expected a parts-mode resumable driver");
  }

  return driver;
};

describe("s3-fetch core — resumable uploads", () => {
  const MIB = 1024 * 1024;
  const PART = 5 * MIB;

  const body = bytesOf(2 * PART + 7);

  /** Open a session and land part 1 of `body`, as a crashed process would. */
  const interrupted = async (
    adapter: ReturnType<typeof makeAdapter>
  ): Promise<ResumableUploadSession> => {
    const driver = driverFor(adapter, "big file.bin", {});

    const session = await driver.begin({
      contentType: "application/x-tar",
      total: body.byteLength,
    });

    await driver.uploadPart({ data: body.subarray(0, PART), partNumber: 1 });

    return structuredClone(session);
  };

  test("uploads in parts, with the type, cacheControl, and metadata", async () => {
    const { adapter, fake } = withFake();
    const control = new UploadControl();
    const loaded: number[] = [];

    const result = await new Files({ adapter }).upload("big file.bin", body, {
      cacheControl: "max-age=60",
      contentType: "application/x-tar",
      control,
      metadata: { owner: "ana" },
      onProgress: (progress) => loaded.push(progress.loaded),
    });

    expect(result).toMatchObject({
      contentType: "application/x-tar",
      etag: "etag-4-3",
      key: "big file.bin",
      size: body.byteLength,
    });
    expect(result.lastModified).toBeNumber();
    expect(control.status).toBe("completed");
    expect(loaded.at(-1)).toBe(body.byteLength);
    expect(partNumbers(fake.requests)).toEqual([1, 2, 3]);

    const stored = fake.store.get("big file.bin");
    expect(stored?.bytes).toEqual(body);
    expect(stored).toMatchObject({
      cacheControl: "max-age=60",
      meta: { owner: "ana" },
      type: "application/x-tar",
    });
    expect(fake.uploads.size).toBe(0);
  });

  test("an empty body is one empty part", async () => {
    const { adapter, fake } = withFake();
    await new Files({ adapter }).upload("empty.txt", "", {
      control: new UploadControl(),
    });
    expect(partNumbers(fake.requests)).toEqual([1]);
    expect(fake.store.get("empty.txt")?.bytes.byteLength).toBe(0);
  });

  test("a token resumes in another instance, sending only the missing parts", async () => {
    const { adapter, fake } = withFake();
    const token = await interrupted(adapter);
    expect(token).toEqual({
      bucket: "uploads",
      key: "big file.bin",
      partSize: PART,
      provider: "s3",
      uploadId: "up&1/a",
    });

    fake.requests.length = 0;

    const result = await new Files({
      adapter: makeAdapter({ fetch: fake.fetchImpl }),
    }).upload("big file.bin", body, { control: UploadControl.from(token) });

    expect(partNumbers(fake.requests)).toEqual([2, 3]);
    expect(result.contentType).toBe("application/x-tar");
    expect(fake.store.get("big file.bin")?.bytes).toEqual(body);
  });

  test("probe pages through ListParts and skips a part it can't name", async () => {
    const { adapter, fake } = withFake();
    fake.partsPerPage = 1;
    const driver = driverFor(adapter, "a.bin", {});
    await driver.begin({ contentType: "text/plain", total: 3 });

    for (const partNumber of [1, 2, 3]) {
      // oxlint-disable-next-line no-await-in-loop -- parts land in order, so their etags are predictable
      await driver.uploadPart({ data: new Uint8Array(partNumber), partNumber });
    }

    expect(await driver.probe()).toEqual({
      committedParts: [
        { etag: '"part-etag-1"', partNumber: 1, size: 1 },
        { etag: '"part-etag-2"', partNumber: 2, size: 2 },
        { etag: '"part-etag-3"', partNumber: 3, size: 3 },
      ],
    });

    const partial = makeAdapter({
      fetch: () =>
        Promise.resolve(
          new Response(
            "<ListPartsResult><Part><PartNumber>1</PartNumber></Part><Part><ETag>e</ETag></Part><Part><PartNumber>3</PartNumber><ETag>e</ETag></Part></ListPartsResult>"
          )
        ),
    });

    const resumed = driverFor(partial, "a.bin", {});
    resumed.adopt({
      bucket: "uploads",
      key: "a.bin",
      partSize: PART,
      provider: "s3",
      uploadId: "u",
    });
    expect(await resumed.probe()).toEqual({
      committedParts: [{ etag: "e", partNumber: 3, size: 0 }],
    });
  });

  test("control.abort() and abortUpload() discard the session", async () => {
    const { adapter, fake } = withFake();
    const files = new Files({ adapter });
    const control = new UploadControl();
    let aborted: Promise<void> | undefined;

    const upload = files.upload("big file.bin", body, {
      control,
      onProgress: () => {
        aborted ??= control.abort();
      },
    });

    const error = await expectCode(upload, "Provider");
    expect(error.aborted).toBe(true);
    await aborted;
    expect(fake.uploads.size).toBe(0);

    const token = await interrupted(adapter);
    expect(fake.uploads.size).toBe(1);
    await files.abortUpload("big file.bin", token);
    expect(fake.uploads.size).toBe(0);
    // Already gone: not an error.
    await files.abortUpload("big file.bin", token);

    await expectCode(
      files.upload("big file.bin", body, {
        control: UploadControl.from(token),
      }),
      "NotFound"
    );
  });

  test("a refused abort rejects, and a driver without a session sends none", async () => {
    const { adapter, fake } = withFake();
    const token = await interrupted(adapter);
    fake.denyAll = true;
    await expectCode(
      new Files({ adapter }).abortUpload("big file.bin", token),
      "Unauthorized"
    );

    fake.requests.length = 0;
    await driverFor(adapter, "a.bin", {}).discard();
    expect(fake.requests).toHaveLength(0);
  });

  test("a token for another provider, bucket, or key is Invalid", async () => {
    const { adapter, fake } = withFake();
    const token = await interrupted(adapter);
    fake.requests.length = 0;

    const mismatched = [
      { ...token, key: "other.bin" },
      { ...token, bucket: "other" },
      { key: "big file.bin", provider: "sftp" },
    ] as ResumableUploadSession[];

    for (const session of mismatched) {
      // oxlint-disable-next-line no-await-in-loop -- one refusal at a time keeps a failure readable
      await expectCode(
        new Files({ adapter }).upload("big file.bin", body, {
          control: UploadControl.from(session),
        }),
        "Invalid"
      );
    }

    expect(fake.requests).toHaveLength(0);
  });

  test("part size: a 5 MiB floor, grown to fit 10,000 parts", async () => {
    const { adapter } = withFake();

    const sized = async (partSize: number, total: number) => {
      const driver = driverFor(adapter, "a.bin", { multipart: { partSize } });
      await driver.begin({ contentType: "text/plain", total });

      return driver.partSize;
    };

    expect(await sized(1, 10)).toBe(PART);
    expect(await sized(8 * MIB, 10)).toBe(8 * MIB);
    expect(await sized(PART, 100_000 * MIB)).toBe(10 * MIB);
  });

  test("driving it before begin() or adopt() is Invalid", async () => {
    const { adapter, fake } = withFake();
    const driver = driverFor(adapter, "a.bin", {});
    await expectCode(driver.probe(), "Invalid");
    await expectCode(driver.complete([]), "Invalid");
    await expectCode(
      driver.uploadPart({ data: new Uint8Array(1), partNumber: 1 }),
      "Invalid"
    );
    expect(fake.requests).toHaveLength(0);
  });

  test("metadata that can't be a header is refused before a session opens", async () => {
    const { adapter, fake } = withFake();
    await expectCode(
      new Files({ adapter }).upload("a.bin", "x", {
        control: new UploadControl(),
        metadata: { name: "caf\u00E9" },
      }),
      "Invalid"
    );
    expect(fake.requests).toHaveLength(0);
  });

  test("a part without an ETag fails for good", async () => {
    const fake = makeFakeS3();

    const adapter = makeAdapter({
      fetch: async (request) => {
        const res = await fake.fetchImpl(request);

        return request.method === "PUT" ? new Response(null) : res;
      },
    });

    const error = await expectCode(
      new Files({ adapter }).upload("a.bin", "x", {
        control: new UploadControl(),
        retries: 3,
      }),
      "Provider"
    );

    expect(error.message).toMatch(/returned no ETag for part 1/u);
    expect(partNumbers(fake.requests)).toEqual([1]);
  });

  test("a late <Error> in a 200 from CompleteMultipartUpload is retried", async () => {
    const fake = makeFakeS3();
    let completes = 0;

    const adapter = makeAdapter({
      fetch: async (request) => {
        if (
          request.method === "POST" &&
          new URL(request.url).searchParams.has("uploadId")
        ) {
          completes += 1;

          if (completes === 1) {
            return new Response(
              "<Error><Code>InternalError</Code><Message>try again</Message></Error>"
            );
          }
        }

        return await fake.fetchImpl(request);
      },
    });

    await new Files({ adapter }).upload("a.txt", "hello", {
      control: new UploadControl(),
      retries: { backoff: () => 0, max: 1 },
    });
    expect(completes).toBe(2);
    expect(fake.store.get("a.txt")?.bytes.byteLength).toBe(5);
  });

  test("an unreadable or cut-off completion is never reported as success", async () => {
    const cutOff = [
      () => new Response(erroringBody()),
      () => new Response('<?xml version="1.0" encoding="UTF-8"?>\n  \n'),
      () => new Response("<CompleteMultipartUploadResult><Location>https://"),
    ];

    for (const respond of cutOff) {
      const fake = makeFakeS3();
      let completes = 0;

      const adapter = makeAdapter({
        fetch: (request) => {
          const { searchParams } = new URL(request.url);

          if (request.method !== "POST" || !searchParams.has("uploadId")) {
            return fake.fetchImpl(request);
          }

          completes += 1;

          return completes === 1
            ? Promise.resolve(respond())
            : fake.fetchImpl(request);
        },
      });

      // An older object at the key must not pass for this upload either.
      fake.seed("a.txt", "old");
      const files = new Files({ adapter });
      const control = new UploadControl();
      // oxlint-disable-next-line no-await-in-loop -- each case has its own server
      await expectCode(
        files.upload("a.txt", "hello", { control, retries: 0 }),
        "Provider"
      );
      expect(control.status).toBe("error");
      expect(fake.uploads.size).toBe(1);

      // The session survives, so its token finishes the upload.
      const token = control.toJSON() as ResumableUploadSession;
      // oxlint-disable-next-line no-await-in-loop -- as above
      await files.upload("a.txt", "hello", {
        control: UploadControl.from(token),
      });
      expect(fake.store.get("a.txt")?.bytes.byteLength).toBe(5);
    }
  });

  test("an object that replaced this one before the HEAD isn't reported as it", async () => {
    const fake = makeFakeS3();

    const adapter = makeAdapter({
      fetch: (request) => {
        if (request.method === "HEAD") {
          fake.seed("a.txt", "someone else's", "text/other");
        }

        return fake.fetchImpl(request);
      },
    });

    expect(
      await new Files({ adapter }).upload("a.txt", "hello", {
        contentType: "text/x-custom",
        control: new UploadControl(),
      })
    ).toEqual({
      contentType: "text/x-custom",
      etag: "etag-2-1",
      key: "a.txt",
      size: 5,
    });
  });

  test("a HEAD without a length or type falls back to what was sent", async () => {
    const fake = makeFakeS3();

    const adapter = makeAdapter({
      fetch: async (request) => {
        const res = await fake.fetchImpl(request);

        return request.method === "HEAD"
          ? new Response(null, {
              headers: { etag: res.headers.get("etag") ?? "" },
            })
          : res;
      },
    });

    expect(
      await new Files({ adapter }).upload("a.txt", "hello", {
        contentType: "text/x-custom",
        control: new UploadControl(),
      })
    ).toEqual({
      contentType: "text/x-custom",
      etag: "etag-2-1",
      key: "a.txt",
      size: 5,
    });
  });

  test("a finished upload stays finished when the HEAD after it times out", async () => {
    const fake = makeFakeS3();

    const adapter = makeAdapter({
      fetch: (request) =>
        request.method === "HEAD"
          ? // oxlint-disable-next-line promise/avoid-new -- a HEAD that never answers
            new Promise<never>(() => {
              // Never settles.
            })
          : fake.fetchImpl(request),
    });

    const control = new UploadControl();
    expect(
      await new Files({ adapter }).upload("a.txt", "hello", {
        control,
        timeout: 50,
      })
    ).toEqual({
      contentType: "text/plain; charset=utf-8",
      etag: "etag-2-1",
      key: "a.txt",
      size: 5,
    });
    expect(control.status).toBe("completed");
    expect(fake.store.get("a.txt")?.bytes.byteLength).toBe(5);
  });

  test("a finished upload stays finished when the HEAD after it is refused", async () => {
    const fake = makeFakeS3();

    const adapter = makeAdapter({
      fetch: (request) =>
        request.method === "HEAD"
          ? Promise.resolve(new Response(null, { status: 403 }))
          : fake.fetchImpl(request),
    });

    const fresh = await new Files({ adapter }).upload("a.txt", "hello", {
      contentType: "text/x-custom",
      control: new UploadControl(),
    });

    expect(fresh).toEqual({
      contentType: "text/x-custom",
      etag: "etag-2-1",
      key: "a.txt",
      size: 5,
    });

    // A resume token has no type, so it comes from the key.
    const driver = driverFor(adapter, "clip.mp4", {});
    const session = await driver.begin({ contentType: "x/y", total: 1 });

    const resumed = await new Files({ adapter }).upload("clip.mp4", "x", {
      control: UploadControl.from(session),
    });

    expect(resumed.contentType).toBe("video/mp4");
  });

  test("a session that opens after the attempt timed out is discarded", async () => {
    const fake = makeFakeS3();
    const discarded = Promise.withResolvers<undefined>();

    const adapter = makeAdapter({
      fetch: async (request) => {
        if (request.method === "POST") {
          await Bun.sleep(30);
          // The timeout must not have cancelled the request itself.
          expect(request.signal.aborted).toBe(false);
        }

        const res = await fake.fetchImpl(request);

        if (request.method === "DELETE") {
          discarded.resolve();
        }

        return res;
      },
    });

    const error = await expectCode(
      new Files({ adapter }).upload("a.txt", "hello", {
        control: new UploadControl(),
        timeout: 5,
      }),
      "Provider"
    );

    expect(error.timedOut).toBe(true);
    await discarded.promise;
    expect(fake.uploads.size).toBe(0);
  });

  test("the signal reaches the part, probe, complete, and HEAD requests", async () => {
    const { adapter, fake } = withFake();
    const controller = new AbortController();
    const { signal } = controller;
    const driver = driverFor(adapter, "a.bin", {});
    await driver.begin({ contentType: "text/plain", signal, total: 1 });

    const part = await driver.uploadPart({
      data: new Uint8Array(1),
      partNumber: 1,
      signal,
    });

    await driver.probe({ signal });
    await driver.complete([part], { signal });
    expect(fake.requests.map(({ method }) => method)).toEqual([
      "POST",
      "PUT",
      "GET",
      "POST",
      "HEAD",
    ]);
    controller.abort();
    // Not CreateMultipartUpload: cancelling it could orphan a session.
    expect(fake.requests.map((request) => request.signal.aborted)).toEqual([
      false,
      true,
      true,
      true,
      true,
    ]);
  });
});
