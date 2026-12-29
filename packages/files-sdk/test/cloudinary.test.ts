// oxlint-disable promise/prefer-await-to-callbacks -- Cloudinary's upload_stream and node Writable are callback-shaped by design.
import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Writable } from "node:stream";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { unrangedResponse } from "./unranged-response.js";

const CLOUD_NAME = "test-cloud";
const API_KEY = "test-key";
const API_SECRET = "test-secret";

const configMock = mock(() => ({}));

const uploadStreamMock = mock(
  (_opts: unknown, callback: (err: Error | null, result?: unknown) => void) => {
    let captured: Buffer = Buffer.alloc(0);

    const stream = new Writable({
      final(cb) {
        callback(null, {
          bytes: captured.byteLength,
          created_at: "2024-01-01T00:00:00Z",
          etag: "etag-123",
          format: "txt",
          public_id: "test-file",
          resource_type: "raw",
          secure_url: `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/test-file`,
          type: "upload",
          url: `http://res.cloudinary.com/${CLOUD_NAME}/raw/upload/test-file`,
          version: 1,
        });
        cb();
      },
      write(chunk: Buffer, _enc, cb) {
        captured = Buffer.concat([captured, chunk]);
        cb();
      },
    });

    return stream;
  }
);

const uploadMock = mock((_url: string, _opts: unknown) =>
  Promise.resolve({
    bytes: 5,
    public_id: "destination",
    resource_type: "raw",
  })
);

const destroyMock = mock((_id: string, _opts: unknown) =>
  Promise.resolve({ result: "ok" })
);

const renameMock = mock((_from: string, _to: string, _opts: unknown) =>
  Promise.resolve({ public_id: "destination", resource_type: "raw" })
);

const resourceMock = mock((_id: string, _opts: unknown) =>
  Promise.resolve({
    bytes: 5,
    created_at: "2024-01-01T00:00:00Z",
    etag: "etag-123",
    format: "txt",
    public_id: "test-file",
    resource_type: "raw",
    secure_url: `https://res.cloudinary.com/${CLOUD_NAME}/raw/upload/test-file.txt`,
    type: "upload",
  })
);

const resourcesMock = mock((_opts: unknown) =>
  Promise.resolve({
    resources: [
      {
        bytes: 5,
        created_at: "2024-01-01T00:00:00Z",
        etag: "etag-a",
        format: "txt",
        public_id: "a.txt",
        resource_type: "raw",
        type: "upload",
      },
      {
        bytes: 10,
        created_at: "2024-01-01T00:00:00Z",
        etag: "etag-b",
        format: "txt",
        public_id: "b.txt",
        resource_type: "raw",
        type: "upload",
      },
    ],
  })
);

const urlMock = mock(
  (publicId: string, opts: { resource_type?: string; type?: string }) =>
    `https://res.cloudinary.com/${CLOUD_NAME}/${opts.resource_type ?? "raw"}/${opts.type ?? "upload"}/${publicId}`
);

const apiSignRequestMock = mock(
  (_params: Record<string, unknown>, _secret: string) => "signature-abc"
);

const privateDownloadUrlMock = mock(
  (publicId: string, format: string, opts: Record<string, unknown>) =>
    `https://res.cloudinary.com/${CLOUD_NAME}/raw/private/${publicId}.${format}?expires=${opts.expires_at as number}&signed=1`
);

mock.module("cloudinary", () => ({
  v2: {
    api: {
      resource: resourceMock,
      resources: resourcesMock,
    },
    config: configMock,
    uploader: {
      destroy: destroyMock,
      rename: renameMock,
      upload: uploadMock,
      upload_stream: uploadStreamMock,
    },
    url: urlMock,
    utils: {
      api_sign_request: apiSignRequestMock,
      private_download_url: privateDownloadUrlMock,
    },
  },
}));

const { cloudinary, mapCloudinaryError } =
  await import("../src/cloudinary/index.js");

const originalFetch = globalThis.fetch;

describe("cloudinary adapter", () => {
  beforeEach(() => {
    configMock.mockClear();
    uploadStreamMock.mockClear();
    uploadMock.mockClear();
    destroyMock.mockClear();
    renameMock.mockClear();
    resourceMock.mockClear();
    resourcesMock.mockClear();
    urlMock.mockClear();
    apiSignRequestMock.mockClear();
    privateDownloadUrlMock.mockClear();
    delete process.env.CLOUDINARY_URL;
    delete process.env.CLOUDINARY_CLOUD_NAME;
    delete process.env.CLOUDINARY_API_KEY;
    delete process.env.CLOUDINARY_API_SECRET;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("construction > missing cloudName throws", () => {
    expect(
      () =>
        new Files({
          adapter: cloudinary({}),
        })
    ).toThrow(/missing cloudName/u);
    expect(() => cloudinary({})).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("construction > picks up CLOUDINARY_URL", () => {
    process.env.CLOUDINARY_URL = `cloudinary://${API_KEY}:${API_SECRET}@${CLOUD_NAME}`;
    const files = new Files({ adapter: cloudinary({}) });
    expect(files.adapter.name).toBe("cloudinary");
    expect(configMock).toHaveBeenCalledWith(
      expect.objectContaining({
        api_key: API_KEY,
        api_secret: API_SECRET,
        cloud_name: CLOUD_NAME,
      })
    );
  });

  test("construction > picks up individual env vars", () => {
    process.env.CLOUDINARY_CLOUD_NAME = CLOUD_NAME;
    process.env.CLOUDINARY_API_KEY = API_KEY;
    process.env.CLOUDINARY_API_SECRET = API_SECRET;
    const files = new Files({ adapter: cloudinary({}) });
    expect(files.adapter.name).toBe("cloudinary");
  });

  test("construction > resourceType defaults to raw", () => {
    const adapter = cloudinary({ cloudName: CLOUD_NAME });
    expect(adapter.resourceType).toBe("raw");
    expect(adapter.type).toBe("upload");
  });

  test("upload > delegates to upload_stream and returns metadata", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    const result = await files.upload("test-file", "hello");
    expect(uploadStreamMock).toHaveBeenCalledWith(
      expect.objectContaining({
        overwrite: true,
        public_id: "test-file",
        resource_type: "raw",
        type: "upload",
      }),
      expect.any(Function)
    );
    expect(result.key).toBe("test-file");
    expect(result.size).toBe(5);
    expect(result.etag).toBe("etag-123");
    expect(result.lastModified).toBe(
      new Date("2024-01-01T00:00:00Z").getTime()
    );
  });

  test("upload > accepts Uint8Array body", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await files.upload("k", new Uint8Array([1, 2, 3]));
    expect(uploadStreamMock).toHaveBeenCalled();
  });

  test("upload > rejects cacheControl", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.upload("k", "data", { cacheControl: "max-age=60" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("cacheControl"),
    });
  });

  test("upload > rejects non-empty metadata", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.upload("k", "data", { metadata: { owner: "alice" } })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("metadata"),
    });
  });

  test("upload > accepts empty metadata object", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const result = await files.upload("k", "data", { metadata: {} });
    expect(result.key).toBe("test-file");
  });

  test("download > fetches the file and returns StoredFile", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response("hello", {
          headers: { "content-type": "text/plain" },
          status: 200,
        })
      )
    ) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const file = await files.download("test-file");
    expect(file.key).toBe("test-file");
    expect(file.size).toBe(5);
    expect(file.etag).toBe("etag-123");
    expect(await file.text()).toBe("hello");
  });

  test("download > a failed lookup stops the body download", async () => {
    const seen: AbortSignal[] = [];
    globalThis.fetch = mock((_url: unknown, init?: RequestInit) => {
      seen.push(init?.signal as AbortSignal);

      return Promise.resolve(new Response("hello"));
    }) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
      retries: 0,
    });

    const { signal } = new AbortController();
    await files.download("test-file", { signal });
    expect(seen[0]?.aborted).toBe(false);

    resourceMock.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("Rate Limit Exceeded"), { http_code: 420 })
      )
    );
    await expect(files.download("test-file", { signal })).rejects.toMatchObject(
      { code: "Provider" }
    );
    expect(seen[1]?.aborted).toBe(true);
  });

  test("download > surfaces 404 as NotFound", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response("", { status: 404 }))
    ) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.download("missing")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("download > forwards a Range header and reports the slice length", async () => {
    let seenRange: string | null | undefined;
    globalThis.fetch = mock((_url: unknown, init?: RequestInit) => {
      seenRange = new Headers(init?.headers).get("range");

      return Promise.resolve(
        new Response("ell", {
          headers: { "content-type": "text/plain" },
          status: 206,
        })
      );
    }) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const file = await files.download("test-file", {
      range: { end: 3, start: 1 },
    });

    expect(seenRange).toBe("bytes=1-3");
    expect(await file.text()).toBe("ell");
    // The full asset is larger; a ranged read reports the slice length.
    expect(file.size).toBe(3);
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const { response, state } = unrangedResponse();
    globalThis.fetch = (() =>
      Promise.resolve(response)) as unknown as typeof fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.download("test-file", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
    expect(state.cancelled).toBe(true);
  });

  test("head > returns metadata only, without fetching the body", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(
        new Response("hello", {
          headers: { "content-type": "text/plain" },
          status: 200,
        })
      )
    ) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const file = await files.head("test-file");
    expect(file.key).toBe("test-file");
    expect(file.size).toBe(5);
    expect(file.contentType).toBe("application/octet-stream");
    expect(file).not.toHaveProperty("text");
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("exists > returns true when found", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.exists("test-file")).resolves.toBe(true);
  });

  test("exists > returns false on 404", async () => {
    resourceMock.mockRejectedValueOnce({
      error: { http_code: 404, message: "Not found" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.exists("missing")).resolves.toBe(false);
  });

  test("exists > rethrows non-NotFound errors", async () => {
    resourceMock.mockRejectedValueOnce({
      error: { http_code: 401, message: "Unauthorized" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.exists("k")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("delete > delegates to uploader.destroy", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await files.delete("test-file");
    expect(destroyMock).toHaveBeenCalledWith(
      "test-file",
      expect.objectContaining({
        invalidate: true,
        resource_type: "raw",
        type: "upload",
      })
    );
  });

  test("copy > re-uploads from delivery URL", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await files.copy("source", "destination");
    expect(urlMock).toHaveBeenCalledWith(
      "source",
      expect.objectContaining({ resource_type: "raw", type: "upload" })
    );
    expect(uploadMock).toHaveBeenCalledWith(
      expect.stringContaining("source"),
      expect.objectContaining({
        // Overwriting a destination purges its stale CDN copy.
        invalidate: true,
        overwrite: true,
        public_id: "destination",
        resource_type: "raw",
        type: "upload",
      })
    );
  });

  test("copy > a private or authenticated source goes through a signed URL", async () => {
    for (const type of ["private", "authenticated"] as const) {
      uploadMock.mockClear();
      urlMock.mockClear();

      const files = new Files({
        adapter: cloudinary({
          apiKey: API_KEY,
          apiSecret: API_SECRET,
          cloudName: CLOUD_NAME,
          type,
        }),
      });

      // oxlint-disable-next-line eslint/no-await-in-loop -- one delivery type checked at a time
      await files.copy("source", "destination");
      expect(uploadMock).toHaveBeenCalledWith(
        expect.stringMatching(/\/source\.txt\?expires=\d+&signed=1$/u),
        expect.objectContaining({ public_id: "destination", type })
      );
      // The unsigned delivery URL answers 401 for these types.
      expect(urlMock).not.toHaveBeenCalled();
    }
  });

  test("copy > a private source without signing credentials is Unsupported", async () => {
    uploadMock.mockClear();

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME, type: "private" }),
    });

    await expect(files.copy("source", "destination")).rejects.toMatchObject({
      code: "Unsupported",
    });
    expect(uploadMock).not.toHaveBeenCalled();
  });

  test("move > delegates to native uploader.rename, not copy+delete", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await files.move("source", "destination");
    expect(renameMock).toHaveBeenCalledWith(
      "source",
      "destination",
      expect.objectContaining({ resource_type: "raw", type: "upload" })
    );
    // Native rename — no byte round-trip, no separate delete.
    expect(uploadMock).not.toHaveBeenCalled();
    expect(destroyMock).not.toHaveBeenCalled();
  });

  test("list > forwards prefix and cursor; clamps limit", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await files.list({ cursor: "next-cursor", limit: 1000, prefix: "user-1/" });
    expect(resourcesMock).toHaveBeenCalledWith(
      expect.objectContaining({
        max_results: 500,
        next_cursor: "next-cursor",
        prefix: "user-1/",
        resource_type: "raw",
        type: "upload",
      })
    );
  });

  test("list > maps response to FileInfo items", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const { items, cursor } = await files.list();
    expect(items).toHaveLength(2);
    expect(items[0]?.key).toBe("a.txt");
    expect(items[0]?.etag).toBe("etag-a");
    expect(cursor).toBeUndefined();
  });

  test("list > a delimiter synthesizes common prefixes from public_ids", async () => {
    const base = {
      created_at: "2024-01-01T00:00:00Z",
      etag: "etag-x",
      format: "jpg",
      resource_type: "image",
      type: "upload",
    };

    resourcesMock.mockResolvedValueOnce({
      resources: [
        { ...base, bytes: 1, public_id: "photos/cover.jpg" },
        { ...base, bytes: 2, public_id: "photos/2023/a.jpg" },
        { ...base, bytes: 3, public_id: "photos/2024/b.jpg" },
      ],
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME, resourceType: "image" }),
    });

    const { items, prefixes } = await files.list({
      delimiter: "/",
      prefix: "photos/",
    });

    expect(items.map((i) => i.key)).toEqual(["photos/cover.jpg"]);
    expect(prefixes).toEqual(["photos/2023/", "photos/2024/"]);
  });

  test("list > surfaces next_cursor when present", async () => {
    resourcesMock.mockResolvedValueOnce({
      next_cursor: "page-2",
      resources: [
        {
          bytes: 5,
          created_at: "2024-01-01T00:00:00Z",
          etag: "x",
          format: "txt",
          public_id: "x.txt",
          resource_type: "raw",
          type: "upload",
        },
      ],
    } as never);

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const { cursor } = await files.list();
    expect(cursor).toBe("page-2");
  });

  test("url > returns public delivery URL for type=upload", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const url = await files.url("test-file");
    expect(url).toContain(CLOUD_NAME);
    expect(url).toContain("test-file");
    expect(urlMock).toHaveBeenCalledWith(
      "test-file",
      expect.objectContaining({
        resource_type: "raw",
        secure: true,
        type: "upload",
      })
    );
  });

  test("url > rejects responseContentDisposition", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.url("test-file", { responseContentDisposition: "attachment" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("responseContentDisposition"),
    });
    await expectDispositionRefusal(
      files.url("test-file", { responseContentDisposition: "attachment" })
    );
  });

  test("url > refuses an explicit expiresIn for type=upload", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.url("test-file", { expiresIn: 60 })
    ).rejects.toMatchObject({ code: "Unsupported" });
    expect(urlMock).not.toHaveBeenCalled();
  });

  test("url > mints signed URL for type=private with expiresIn", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "private",
      }),
    });

    const url = await files.url("test-file", { expiresIn: 60 });
    expect(privateDownloadUrlMock).toHaveBeenCalledWith(
      "test-file",
      "txt",
      expect.objectContaining({
        // The adapter's own credentials sign the URL, whatever the global
        // `config()` holds.
        api_key: API_KEY,
        api_secret: API_SECRET,
        resource_type: "raw",
        type: "private",
      })
    );
    expect(url).toContain("private");
    expect(url).toContain("signed=1");
  });

  test("signedUploadUrl > computes signature and returns POST shape", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    const signed = await files.signedUploadUrl("upload-key", {
      expiresIn: 3600,
      minSize: 0,
    });

    expect(signed.method).toBe("POST");
    expect(signed.url).toBe(
      `https://api.cloudinary.com/v1_1/${CLOUD_NAME}/raw/upload`
    );

    if (signed.method !== "POST") {
      throw new Error("expected POST shape");
    }

    expect(signed.fields.api_key).toBe(API_KEY);
    expect(signed.fields.signature).toBe("signature-abc");
    expect(signed.fields.public_id).toBe("upload-key");
    // The default `upload` type is Cloudinary's default, so it isn't sent.
    expect(signed.fields.type).toBeUndefined();
    expect(signed.fields.content_type).toBeUndefined();
    const [signedParams, secret] = apiSignRequestMock.mock.calls[0] ?? [];
    expect(secret).toBe(API_SECRET);
    expect(Object.keys(signedParams ?? {}).toSorted()).toEqual([
      "public_id",
      "timestamp",
    ]);
  });

  test("signedUploadUrl > signs and sends a private/authenticated delivery type", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "authenticated",
      }),
    });

    const signed = await files.signedUploadUrl("upload-key", {
      expiresIn: 3600,
    });

    if (signed.method !== "POST") {
      throw new Error("expected POST shape");
    }

    expect(signed.fields.type).toBe("authenticated");
    expect(apiSignRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({
        public_id: "upload-key",
        type: "authenticated",
      }),
      API_SECRET
    );
  });

  test("signedUploadUrl > rejects contentType because Cloudinary cannot bind it", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    await expect(
      files.signedUploadUrl("upload-key", {
        contentType: "text/plain",
        expiresIn: 3600,
      })
    ).rejects.toThrow(/contentType.*not supported/u);
    expect(apiSignRequestMock).not.toHaveBeenCalled();
  });

  test("signedUploadUrl > rejects a positive minSize because Cloudinary cannot enforce it", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    await expect(
      files.signedUploadUrl("upload-key", { expiresIn: 3600, minSize: 1 })
    ).rejects.toThrow(/minSize.*not supported/u);
    expect(apiSignRequestMock).not.toHaveBeenCalled();
  });

  test("capabilities > signedUpload needs both apiKey and apiSecret", () => {
    const signer = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    expect(signer.capabilities.signedUpload).toEqual({
      contentType: false,
      maxSize: false,
      supported: true,
    });

    for (const adapter of [
      cloudinary({ cloudName: CLOUD_NAME }),
      cloudinary({ apiKey: API_KEY, cloudName: CLOUD_NAME }),
    ]) {
      expect(new Files({ adapter }).capabilities.signedUpload).toEqual({
        contentType: false,
        maxSize: false,
        supported: false,
      });
    }
  });

  test("capabilities > signedUrl only for private / authenticated delivery", () => {
    expect(
      new Files({ adapter: cloudinary({ cloudName: CLOUD_NAME }) }).capabilities
    ).toMatchObject({
      cacheControl: false,
      delimiter: "any",
      metadata: false,
      publicUrl: true,
      rangeRead: true,
      serverSideCopy: false,
      signedUrl: { disposition: false, expiry: "none", supported: false },
    });

    for (const type of ["private", "authenticated"] as const) {
      const { capabilities } = new Files({
        adapter: cloudinary({
          apiKey: API_KEY,
          apiSecret: API_SECRET,
          cloudName: CLOUD_NAME,
          type,
        }),
      });

      expect(capabilities.signedUrl).toEqual({
        contentType: false,
        disposition: false,
        expiry: "exact",
        supported: true,
      });
      expect(capabilities.publicUrl).toBe(false);
    }
  });

  test("capabilities > signedUrl needs an API key + secret to sign with", async () => {
    // Without credentials `private_download_url` throws "Must supply
    // api_secret" on every call, so the capability is off and url() /
    // download() refuse up front instead of failing with a retried Provider.
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        cloudName: CLOUD_NAME,
        type: "private",
      }),
      retries: 2,
    });

    expect(files.capabilities.signedUrl.supported).toBe(false);
    await expect(files.url("test-file")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/need both apiKey and apiSecret/u),
    });
    await expect(files.download("test-file")).rejects.toMatchObject({
      code: "Unsupported",
    });
    expect(resourceMock).not.toHaveBeenCalled();
    expect(privateDownloadUrlMock).not.toHaveBeenCalled();
  });

  test("capabilities > a pre-built client configured with credentials can sign", async () => {
    const client = (config: unknown) => ({
      api: { resource: resourceMock },
      config: () => config,
      utils: { private_download_url: privateDownloadUrlMock },
    });

    const configured = new Files({
      adapter: cloudinary({
        client: client({ api_key: API_KEY, api_secret: API_SECRET }) as never,
        cloudName: CLOUD_NAME,
        type: "authenticated",
      }),
    });

    expect(configured.capabilities.signedUrl.supported).toBe(true);
    expect(await configured.url("test-file")).toContain("signed=1");
    // The client's own config signs: no adapter credentials are passed.
    expect(privateDownloadUrlMock.mock.calls.at(-1)?.[2]).not.toHaveProperty(
      "api_secret"
    );

    for (const config of [
      { api_key: API_KEY },
      { api_key: API_KEY, api_secret: "" },
      null,
    ]) {
      expect(
        new Files({
          adapter: cloudinary({
            client: client(config) as never,
            cloudName: CLOUD_NAME,
            type: "authenticated",
          }),
        }).capabilities.signedUrl.supported
      ).toBe(false);
    }
  });

  test("signedUploadUrl > throws when apiSecret is missing", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(
      files.signedUploadUrl("k", { expiresIn: 3600 })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("apiSecret"),
    });
  });

  test("signedUploadUrl > rejects maxSize because Cloudinary cannot enforce it", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
      }),
    });

    await expect(
      files.signedUploadUrl("upload-key", {
        expiresIn: 3600,
        maxSize: 1024,
      })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/maxSize.*not supported/u),
    });
    expect(apiSignRequestMock).not.toHaveBeenCalled();
  });

  test("error mapping > http_code 404 maps to NotFound", async () => {
    resourceMock.mockRejectedValueOnce({
      error: { http_code: 404, message: "Not found" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.head("missing")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("error mapping > http_code 401 maps to Unauthorized", async () => {
    resourceMock.mockRejectedValueOnce({
      http_code: 401,
      message: "Unauthorized",
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.head("k")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("error mapping > unknown error falls back to Provider", async () => {
    resourceMock.mockRejectedValueOnce(new Error("boom"));

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.head("k")).rejects.toMatchObject({
      code: "Provider",
    });
  });

  test("mapCloudinaryError > passes through existing FilesError", () => {
    const original = new FilesError("NotFound", "already mapped");
    expect(mapCloudinaryError(original)).toBe(original);
  });

  test("mapCloudinaryError > a non-object error falls back to Provider", () => {
    expect(mapCloudinaryError("boom").code).toBe("Provider");
    expect(mapCloudinaryError(null).code).toBe("Provider");
  });

  test("move > maps a rename failure", async () => {
    renameMock.mockRejectedValueOnce({
      error: { http_code: 404, message: "Resource not found" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.move("source", "destination")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("construction > malformed CLOUDINARY_URL falls through to plain envs", () => {
    process.env.CLOUDINARY_URL = "not-a-cloudinary-url";
    process.env.CLOUDINARY_CLOUD_NAME = CLOUD_NAME;
    const files = new Files({ adapter: cloudinary({}) });
    expect(files.adapter.name).toBe("cloudinary");
  });

  test("construction > skips config() when `client` is passed", () => {
    const files = new Files({
      adapter: cloudinary({
        client: {} as never,
        cloudName: CLOUD_NAME,
      }),
    });

    expect(files.adapter.name).toBe("cloudinary");
    expect(configMock).not.toHaveBeenCalled();
  });

  test("upload > resourceType=image returns image/<format> contentType", async () => {
    uploadStreamMock.mockImplementationOnce(
      (
        _opts: unknown,
        callback: (err: Error | null, result?: unknown) => void
      ) => {
        const stream = new Writable({
          final(cb) {
            callback(null, {
              bytes: 100,
              created_at: "2024-01-01T00:00:00Z",
              etag: "img-etag",
              format: "png",
              public_id: "logo",
              resource_type: "image",
              type: "upload",
            });
            cb();
          },
          write(_chunk: Buffer, _enc, cb) {
            cb();
          },
        });

        return stream;
      }
    );

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME, resourceType: "image" }),
    });

    const result = await files.upload("logo", new Uint8Array([1, 2, 3]));
    expect(result.contentType).toBe("image/png");
  });

  test("upload > resourceType=video returns video/<format> contentType", async () => {
    uploadStreamMock.mockImplementationOnce(
      (
        _opts: unknown,
        callback: (err: Error | null, result?: unknown) => void
      ) => {
        const stream = new Writable({
          final(cb) {
            callback(null, {
              bytes: 1024,
              created_at: "2024-01-01T00:00:00Z",
              etag: "vid-etag",
              format: "mp4",
              public_id: "clip",
              resource_type: "video",
              type: "upload",
            });
            cb();
          },
          write(_chunk: Buffer, _enc, cb) {
            cb();
          },
        });

        return stream;
      }
    );

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME, resourceType: "video" }),
    });

    const result = await files.upload("clip", new Uint8Array([1, 2, 3]));
    expect(result.contentType).toBe("video/mp4");
  });

  test.each([
    ["image", "jpg", "image/jpeg"],
    ["image", "svg", "image/svg+xml"],
    ["image", "pdf", "application/pdf"],
    ["image", "webp", "image/webp"],
    ["video", "mov", "video/quicktime"],
    ["video", "mp3", "audio/mpeg"],
    ["image", "cr2", "image/cr2"],
  ])("head > a %s asset in format %s is %s", async (kind, format, expected) => {
    const asset = await resourceMock("a", {});
    resourceMock.mockImplementationOnce(() =>
      Promise.resolve({ ...asset, format, resource_type: kind })
    );
    const adapter = cloudinary({ cloudName: CLOUD_NAME });
    const head = await adapter.head("a");
    expect(head.contentType).toBe(expected);
  });

  test("upload > caller-supplied contentType overrides inferred", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const result = await files.upload("k", "hello", {
      contentType: "application/json",
    });

    expect(result.contentType).toBe("application/json");
  });

  test("upload > accepts ReadableStream body", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array([1, 2]));
        controller.enqueue(new Uint8Array([3, 4]));
        controller.close();
      },
    });

    const result = await files.upload("k", stream);
    expect(result.key).toBe("test-file");
  });

  test("upload > surfaces upload_stream callback error as Provider", async () => {
    uploadStreamMock.mockImplementationOnce(
      (
        _opts: unknown,
        callback: (err: Error | null, result?: unknown) => void
      ) => {
        const stream = new Writable({
          final(cb) {
            const err = new Error("upstream rejected") as Error & {
              http_code?: number;
            };

            err.http_code = 401;
            callback(err);
            cb();
          },
          write(_chunk: Buffer, _enc, cb) {
            cb();
          },
        });

        return stream;
      }
    );

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.upload("k", "data")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("upload > upload_stream returning no result throws Provider", async () => {
    uploadStreamMock.mockImplementationOnce(
      (
        _opts: unknown,
        callback: (err: Error | null, result?: unknown) => void
      ) => {
        const stream = new Writable({
          final(cb) {
            callback(null);
            cb();
          },
          write(_chunk: Buffer, _enc, cb) {
            cb();
          },
        });

        return stream;
      }
    );

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.upload("k", "data")).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("no result"),
    });
  });

  test("copy > surfaces uploader.upload errors", async () => {
    uploadMock.mockRejectedValueOnce({
      error: { http_code: 404, message: "source missing" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.copy("missing", "dest")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("delete > surfaces uploader.destroy errors", async () => {
    destroyMock.mockRejectedValueOnce({
      http_code: 403,
      message: "forbidden",
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.delete("k")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("list > surfaces api.resources errors", async () => {
    resourcesMock.mockRejectedValueOnce({
      error: { http_code: 401, message: "no auth" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.list()).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("download > surfaces api.resource errors", async () => {
    resourceMock.mockRejectedValueOnce({
      error: { http_code: 401, message: "no auth" },
    });

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.download("k")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("download > CDN statuses map to the standard buckets", async () => {
    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
      retries: 0,
    });

    for (const [status, code] of [
      [401, "Unauthorized"],
      [403, "Unauthorized"],
      [404, "NotFound"],
      [409, "Conflict"],
      [412, "Conflict"],
    ] as const) {
      globalThis.fetch = mock(() =>
        Promise.resolve(new Response("", { status, statusText: "x" }))
      ) as unknown as typeof globalThis.fetch;
      // oxlint-disable-next-line no-await-in-loop -- each status is checked in turn.
      await expect(files.download("k")).rejects.toMatchObject({ code });
    }
  });

  test("download > raw 500 from CDN surfaces as Provider", async () => {
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response("server error", { status: 500 }))
    ) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    await expect(files.download("k")).rejects.toMatchObject({
      code: "Provider",
      message: expect.stringContaining("500"),
    });
  });

  test("url > type=private without format on resource throws Unsupported", async () => {
    resourceMock.mockResolvedValueOnce({
      bytes: 0,
      created_at: "2024-01-01T00:00:00Z",
      // no format field
      public_id: "raw-no-ext",
      resource_type: "raw",
      type: "private",
    } as never);

    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "private",
      }),
    });

    await expect(files.url("raw-no-ext")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("no format"),
    });
  });

  test("url > type=authenticated uses signedUrlExpiresIn default when no per-call expiry", async () => {
    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        signedUrlExpiresIn: 120,
        type: "authenticated",
      }),
    });

    await files.url("test-file");
    expect(privateDownloadUrlMock).toHaveBeenCalledWith(
      "test-file",
      "txt",
      expect.objectContaining({
        resource_type: "raw",
        type: "authenticated",
      })
    );
    const call = privateDownloadUrlMock.mock.calls.at(-1);

    if (!call) {
      throw new Error("expected private_download_url to have been called");
    }

    const expiresAt = (call[2] as { expires_at: number }).expires_at;
    const expected = Math.floor(Date.now() / 1000) + 120;
    expect(Math.abs(expiresAt - expected)).toBeLessThan(5);
  });

  test("download > type=private reads through a signed download URL", async () => {
    const seen: string[] = [];
    globalThis.fetch = mock((url: string) => {
      seen.push(url);

      return Promise.resolve(new Response("hello", { status: 200 }));
    }) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "private",
      }),
    });

    const file = await files.download("test-file");
    expect(await file.text()).toBe("hello");
    expect(privateDownloadUrlMock).toHaveBeenCalledWith(
      "test-file",
      "txt",
      expect.objectContaining({ resource_type: "raw", type: "private" })
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]).toContain("signed=1");
    expect(urlMock).not.toHaveBeenCalled();
  });

  test("download > type=authenticated without a stored format fails permanently", async () => {
    resourceMock.mockResolvedValueOnce({
      bytes: 0,
      public_id: "raw-no-ext",
      resource_type: "raw",
      type: "authenticated",
    } as never);
    globalThis.fetch = mock(() =>
      Promise.resolve(new Response("x", { status: 200 }))
    ) as unknown as typeof globalThis.fetch;

    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "authenticated",
      }),
    });

    await expect(files.download("raw-no-ext")).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringContaining("no format"),
      permanent: true,
    });
    expect(resourceMock).toHaveBeenCalledTimes(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  test("download forwards the signal to the delivery fetch", async () => {
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenSignal = init?.signal ?? undefined;

      return Promise.resolve(
        new Response("hello", {
          headers: { "content-type": "text/plain" },
          status: 200,
        })
      );
    }) as typeof fetch;

    const files = new Files({
      adapter: cloudinary({ cloudName: CLOUD_NAME }),
    });

    const caller = new AbortController();
    await files.download("test-file", { signal: caller.signal });
    expect(seenSignal?.aborted).toBe(false);
    caller.abort();
    expect(seenSignal?.aborted).toBe(true);
  });
});

const cldFinalJson = (bytes: number) =>
  Response.json({
    bytes,
    created_at: "2024-01-02T03:04:05Z",
    etag: "cld-etag",
    public_id: "doc",
    resource_type: "raw",
  });

// bytes start-end/total → true when this chunk completes the file.
const cldIsFinal = (range: string): boolean => {
  const match = /bytes \d+-(?<end>\d+)\/(?<total>\d+)/u.exec(range);

  return match ? Number(match[1]) + 1 === Number(match[2]) : false;
};

const withCreds = () =>
  cloudinary({
    apiKey: API_KEY,
    apiSecret: API_SECRET,
    cloudName: CLOUD_NAME,
  });

describe("cloudinary resumable uploads (chunked)", () => {
  let restoreFetch: () => void;
  afterEach(() => {
    restoreFetch?.();
  });

  const installFetch = (
    handler: (url: string, init: RequestInit) => Response
  ): void => {
    const original = globalThis.fetch;
    restoreFetch = () => {
      globalThis.fetch = original;
    };

    globalThis.fetch = ((url: string, init: RequestInit = {}) =>
      Promise.resolve(handler(url, init))) as unknown as typeof fetch;
  };

  const finalJson = cldFinalJson;
  const isFinal = cldIsFinal;

  test("fresh upload posts a signed chunk and completes", async () => {
    const headers: Record<string, string>[] = [];
    installFetch((_url, init) => {
      const h = init.headers as Record<string, string>;
      headers.push(h);

      return isFinal(h["Content-Range"] ?? "")
        ? finalJson(5)
        : Response.json({});
    });
    const files = new Files({ adapter: withCreds() });
    const control = new UploadControl();
    const result = await files.upload("doc", "hello", { control });
    expect(result.key).toBe("doc");
    expect(result.size).toBe(5);
    expect(result.etag).toBe("cld-etag");
    expect(control.status).toBe("completed");
    expect(control.session?.provider).toBe("cloudinary");
    expect(headers[0]?.["Content-Range"]).toBe("bytes 0-4/5");
    expect(headers[0]?.["X-Unique-Upload-Id"]).toBeDefined();
  });

  test("a private/authenticated type is signed and sent with each chunk", async () => {
    const forms: FormData[] = [];
    installFetch((_url, init) => {
      forms.push(init.body as FormData);

      return finalJson(5);
    });
    apiSignRequestMock.mockClear();

    const files = new Files({
      adapter: cloudinary({
        apiKey: API_KEY,
        apiSecret: API_SECRET,
        cloudName: CLOUD_NAME,
        type: "private",
      }),
    });

    await files.upload("doc", "hello", { control: new UploadControl() });
    expect(forms[0]?.get("type")).toBe("private");
    expect(apiSignRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ public_id: "doc", type: "private" }),
      API_SECRET
    );
  });

  test("each chunk signs and sends invalidate, so an overwrite purges the CDN copy", async () => {
    const forms: FormData[] = [];
    installFetch((_url, init) => {
      forms.push(init.body as FormData);

      return finalJson(5);
    });
    apiSignRequestMock.mockClear();
    const files = new Files({ adapter: withCreds() });
    await files.upload("doc", "hello", { control: new UploadControl() });
    expect(forms[0]?.get("invalidate")).toBe("true");
    expect(apiSignRequestMock).toHaveBeenCalledWith(
      expect.objectContaining({ invalidate: "true", public_id: "doc" }),
      API_SECRET
    );
  });

  test("the default upload type is not sent", async () => {
    const forms: FormData[] = [];
    installFetch((_url, init) => {
      forms.push(init.body as FormData);

      return finalJson(5);
    });
    const files = new Files({ adapter: withCreds() });
    await files.upload("doc", "hello", { control: new UploadControl() });
    expect(forms[0]?.has("type")).toBe(false);
  });

  test("an empty body goes up single-shot, without a chunk Content-Range", async () => {
    const inits: RequestInit[] = [];
    installFetch((_url, init) => {
      inits.push(init);

      return finalJson(0);
    });
    const files = new Files({ adapter: withCreds() });

    const result = await files.upload("doc", "", {
      control: new UploadControl(),
    });

    expect(result.size).toBe(0);
    expect(inits).toHaveLength(1);
    expect(inits[0]?.headers).toBeUndefined();
  });

  test("resume continues from the token's offset", async () => {
    const ranges: string[] = [];
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      ranges.push(range);

      return isFinal(range) ? finalJson(2048) : Response.json({});
    });
    const files = new Files({ adapter: withCreds() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      key: "doc",
      offset: 1024,
      provider: "cloudinary",
      uploadId: "uid-1",
    };

    const result = await files.upload("doc", new Uint8Array(2048), {
      control: UploadControl.from(token),
      multipart: { partSize: 1024 },
    });

    expect(result.size).toBe(2048);
    expect(ranges).toEqual(["bytes 1024-2047/2048"]);
  });

  test("abort stops the upload (discard is a no-op)", async () => {
    installFetch((_url, init) => {
      const range =
        (init.headers as Record<string, string>)["Content-Range"] ?? "";

      return isFinal(range) ? finalJson(2053) : Response.json({});
    });
    const files = new Files({ adapter: withCreds() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab", new Uint8Array(2048 + 5), {
      control,
      multipart: { partSize: 1024 },
      onProgress: ({ loaded }) => {
        if (loaded >= 1024 && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(control.status).toBe("aborted");
  });

  test("a failed chunk throws", async () => {
    installFetch(() => new Response("nope", { status: 500 }));
    const files = new Files({ adapter: withCreds() });
    await expect(
      files.upload("x", "data", { control: new UploadControl(), retries: 0 })
    ).rejects.toThrow(/chunk upload failed \(HTTP 500\): nope/u);
  });

  test("a 401 chunk maps to Unauthorized and isn't retried", async () => {
    // A rejected signature fails the same way on every attempt, so it must
    // surface as Unauthorized at once rather than a retried Provider error.
    let calls = 0;
    installFetch(() => {
      calls += 1;

      return new Response(null, { status: 401 });
    });
    const files = new Files({ adapter: withCreds() });
    await expect(
      files.upload("x", "data", { control: new UploadControl(), retries: 3 })
    ).rejects.toMatchObject({
      code: "Unauthorized",
      message: "cloudinary: chunk upload failed (HTTP 401).",
    });
    expect(calls).toBe(1);
  });

  test("driver calls before begin/adopt fail as Invalid", () => {
    const driver = withCreds().resumableUpload?.("doc", {});

    if (driver?.mode !== "offset") {
      throw new Error("expected an offset driver");
    }

    expect(() => driver.probe()).toThrow(
      "cloudinary: resumable upload not started."
    );
  });

  test("resumable requires apiKey + apiSecret", async () => {
    // Chunks are signed with the secret, so without both the driver isn't
    // attached and `capabilities.resumable` reports false.
    for (const adapter of [
      cloudinary({ cloudName: CLOUD_NAME }),
      cloudinary({ apiKey: API_KEY, cloudName: CLOUD_NAME }),
    ]) {
      expect(adapter.resumableUpload).toBeUndefined();
      const files = new Files({ adapter });
      expect(files.capabilities.resumable).toBe(false);
      // oxlint-disable-next-line no-await-in-loop -- each adapter is checked in turn.
      await expect(
        files.upload("x", "data", { control: new UploadControl() })
      ).rejects.toMatchObject({
        code: "Unsupported",
        message: expect.stringMatching(/resumable uploads are not supported/u),
      });
    }

    expect(new Files({ adapter: withCreds() }).capabilities.resumable).toBe(
      true
    );
  });

  test("metadata and cacheControl are rejected", async () => {
    const files = new Files({ adapter: withCreds() });
    await expect(
      files.upload("m", "data", {
        control: new UploadControl(),
        metadata: { a: "b" },
      })
    ).rejects.toThrow(/metadata/u);
    await expect(
      files.upload("c", "data", {
        cacheControl: "public",
        control: new UploadControl(),
      })
    ).rejects.toThrow(/cacheControl/u);
  });

  test("a final chunk without a public_id throws (did not finalize)", async () => {
    installFetch(() => Response.json({}));
    const files = new Files({ adapter: withCreds() });
    await expect(
      files.upload("x", "hi", { control: new UploadControl() })
    ).rejects.toThrow(/did not finalize/u);
  });

  test("resuming a mismatched key throws", async () => {
    const files = new Files({ adapter: withCreds() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      key: "other",
      offset: 0,
      provider: "cloudinary",
      uploadId: "uid-1",
    };

    await expect(
      files.upload("doc", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });

  test("resuming a non-cloudinary token throws", async () => {
    const files = new Files({ adapter: withCreds() });

    const token = {
      bucket: "b",
      key: "x",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("x", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/Cannot resume a gcs/u);
  });
});
