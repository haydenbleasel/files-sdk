import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";

import { Files, FilesError, UploadControl } from "../src/index.js";
import type { ResumableUploadSession } from "../src/index.js";
import { expectDispositionRefusal } from "./disposition-refusal.js";
import { expectSourceReleased, refuseUpload } from "./refused-upload.js";
import { unrangedResponse } from "./unranged-response.js";

// The real error classes, captured before the module is mocked and
// re-exported from the double below. Real `@vercel/blob` errors have
// `name: "Error"` and no `status`, so the adapter has to classify them by
// class; hand-rolled `{ name: "BlobNotFoundError" }` errors would hide that.
// The real `head` and `issueSignedToken` are captured too: the OIDC lookup
// tests delegate to them so `@vercel/blob`'s own credential resolution runs.
// So is the real `get`, for the private-download tests that assert the URL
// it actually requests, and the real `presignUrl`, which signs locally and
// shows which keys its presigned GET URL can't name.
const {
  BlobAccessError,
  BlobClientTokenExpiredError,
  BlobContentTypeNotAllowedError,
  BlobError,
  BlobFileTooLargeError,
  BlobNotFoundError,
  BlobPathnameMismatchError,
  BlobPreconditionFailedError,
  BlobRequestAbortedError,
  BlobServiceNotAvailable,
  BlobStoreNotFoundError,
  BlobStoreSuspendedError,
  get: realGet,
  head: realHead,
  issueSignedToken: realIssueSignedToken,
  presignUrl: realPresignUrl,
} = await import("@vercel/blob");

// Mock @vercel/blob before the adapter imports it.
const putMock = mock((pathname: string, _body: unknown, _opts?: unknown) =>
  Promise.resolve({
    contentDisposition: "",
    contentType: "text/plain",
    downloadUrl: `https://blob.test/${pathname}?download=1`,
    etag: `"etag-${pathname}"`,
    pathname,
    url: `https://blob.test/${pathname}`,
  })
);

const headMock = mock((pathname: string, _opts?: unknown) =>
  Promise.resolve({
    cacheControl: "",
    contentDisposition: "",
    contentType: "text/plain",
    downloadUrl: `https://blob.test/${pathname}?download=1`,
    // The upload path looks a blob up by its URL; its etag is the same.
    etag: `"etag-${pathname.replace("https://blob.test/", "")}"`,
    pathname,
    size: 5,
    uploadedAt: new Date(),
    url: `https://blob.test/${pathname}`,
  })
);

const delMock = mock((_pathname: string | string[], _opts?: unknown) =>
  Promise.resolve()
);

const copyMock = mock((_from: string, to: string, _opts?: unknown) =>
  Promise.resolve({
    contentDisposition: "",
    contentType: "text/plain",
    downloadUrl: `https://blob.test/${to}?download=1`,
    pathname: to,
    url: `https://blob.test/${to}`,
  })
);

const listMock = mock((_opts?: unknown) =>
  Promise.resolve({
    blobs: [
      {
        downloadUrl: "https://blob.test/a/1.txt?download=1",
        etag: '"etag-a/1.txt"',
        pathname: "a/1.txt",
        size: 1,
        uploadedAt: new Date(),
        url: "https://blob.test/a/1.txt",
      },
    ],
    cursor: undefined,
    hasMore: false,
  })
);

type GetMockResult = {
  blob: {
    cacheControl: string;
    contentDisposition: string;
    contentType: string;
    downloadUrl: string;
    etag: string;
    pathname: string;
    size: number;
    uploadedAt: Date;
    url: string;
  };
  headers: Headers;
  statusCode: number;
  stream: ReadableStream<Uint8Array>;
} | null;

const getMock = mock(
  (pathname: string, _opts?: unknown): Promise<GetMockResult> =>
    Promise.resolve({
      blob: {
        cacheControl: "",
        contentDisposition: "",
        contentType: "text/plain",
        downloadUrl: `https://blob.test/${pathname}?download=1`,
        etag: `"etag-${pathname}"`,
        pathname,
        size: 5,
        uploadedAt: new Date(),
        url: `https://blob.test/${pathname}`,
      },
      headers: new Headers(),
      statusCode: 200,
      stream: new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new TextEncoder().encode("hello"));
          c.close();
        },
      }),
    })
);

const createMultipartUploadMock = mock((pathname: string, _opts?: unknown) =>
  Promise.resolve({ key: pathname, uploadId: "mpu-1" })
);

const uploadPartMock = mock(
  (_pathname: string, _body: unknown, opts: { partNumber: number }) =>
    Promise.resolve({
      etag: `etag-${opts.partNumber}`,
      partNumber: opts.partNumber,
    })
);

const completeMultipartUploadMock = mock(
  (pathname: string, _parts: unknown, _opts?: unknown) =>
    Promise.resolve({
      contentType: "application/octet-stream",
      etag: "mpu-final",
      pathname,
      url: `https://blob.example.com/${pathname}`,
    })
);

const issueSignedTokenMock = mock((opts: { validUntil?: number }) =>
  Promise.resolve({
    clientSigningToken: "client-signing-token",
    delegationToken: "delegation-token",
    validUntil: opts.validUntil ?? Date.now() + 3_600_000,
  })
);

const presignUrlMock = mock(
  (
    _token: { delegationToken: string; clientSigningToken: string },
    opts: { operation: string; pathname: string; access: string }
  ) =>
    Promise.resolve({
      presignedUrl: `https://presigned.example.com/${opts.access}/${opts.operation}/${opts.pathname}?sig=abc`,
    })
);

mock.module("@vercel/blob", () => ({
  BlobAccessError,
  BlobClientTokenExpiredError,
  BlobContentTypeNotAllowedError,
  BlobError,
  BlobFileTooLargeError,
  BlobNotFoundError,
  BlobPathnameMismatchError,
  BlobPreconditionFailedError,
  BlobRequestAbortedError,
  BlobServiceNotAvailable,
  BlobStoreNotFoundError,
  BlobStoreSuspendedError,
  completeMultipartUpload: completeMultipartUploadMock,
  copy: copyMock,
  createMultipartUpload: createMultipartUploadMock,
  del: delMock,
  get: getMock,
  head: headMock,
  issueSignedToken: issueSignedTokenMock,
  list: listMock,
  presignUrl: presignUrlMock,
  put: putMock,
  uploadPart: uploadPartMock,
}));

const { vercelBlob } = await import("../src/vercel-blob/index.js");

// Keys for a private `url()`, and whether the presigned GET URL `@vercel/blob`
// builds still names that key. It puts the pathname after the store's host
// unencoded (and takes one starting with `http(s)://` for a whole URL), so
// URL parsing rewrites the `false` rows into a link to something else. The
// adapter refuses those; the "through @vercel/blob" suite below checks each
// row against the real `presignUrl()`.
const PRESIGNED_GET_KEYS: [key: string, named: boolean][] = [
  ["a.txt", true],
  ["docs/my file.txt", true],
  ["日本語/ファイル.txt", true],
  ["a+b&c=d,e;f:g@h$.txt", true],
  ["reports/Invoice #42.pdf", false],
  ["q?x=1.txt", false],
  ["a%41.txt", false],
  ["100%.txt", false],
  ["a\\b.txt", false],
  ["a/../b.txt", false],
  ["../other.txt", false],
  ["a.txt ", false],
  ["https://elsewhere.example/a.txt", false],
  ["http://elsewhere.example/a.txt", false],
];

const PRESIGNABLE_KEYS = PRESIGNED_GET_KEYS.flatMap(([key, named]) =>
  named ? [key] : []
);

const UNPRESIGNABLE_KEYS = PRESIGNED_GET_KEYS.flatMap(([key, named]) =>
  named ? [] : [key]
);

interface AuthOpts {
  token?: string;
  oidcToken?: string;
  storeId?: string;
}

const assertOidc = (opts: AuthOpts | undefined) => {
  if (!opts) {
    throw new Error("expected options to be passed");
  }

  // Env OIDC: just the store id; the SDK finds the token itself.
  expect(opts.token).toBeUndefined();
  expect(opts.oidcToken).toBeUndefined();
  expect(opts.storeId).toBe("abc123store");
};

// The first (and only) call each signing mock received, or a thrown error
// when the code under test never signed.
const firstIssueCall = () => {
  const [call] = issueSignedTokenMock.mock.calls;

  if (!call) {
    throw new Error("expected issueSignedToken to have been called");
  }

  return call[0] as {
    pathname?: string;
    operations?: string[];
    validUntil?: number;
    allowedContentTypes?: string[];
    maximumSizeInBytes?: number;
    abortSignal?: AbortSignal;
  } & AuthOpts;
};

const firstPresignCall = () => {
  const [call] = presignUrlMock.mock.calls;

  if (!call) {
    throw new Error("expected presignUrl to have been called");
  }

  const [token, opts] = call;

  return {
    opts: opts as {
      access: string;
      operation: string;
      pathname: string;
      validUntil?: number;
      allowedContentTypes?: string[];
      maximumSizeInBytes?: number;
      addRandomSuffix?: boolean;
      allowOverwrite?: boolean;
    },
    token,
  };
};

// `validUntil` is `Date.now() + expiresIn * 1000` computed inside the
// adapter; bound it by timestamps taken either side of the call.
const expectValidUntilNear = (
  validUntil: number | undefined,
  before: number,
  after: number,
  expiresInSeconds: number
) => {
  expect(validUntil).toBeDefined();
  expect(validUntil).toBeGreaterThanOrEqual(before + expiresInSeconds * 1000);
  expect(validUntil).toBeLessThanOrEqual(after + expiresInSeconds * 1000);
};

const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  // Make sure OIDC env vars never leak in from the host shell — several
  // tests below assert the RW-token code path runs, which is only true
  // when neither OIDC env var is set.
  delete process.env.VERCEL_OIDC_TOKEN;
  delete process.env.BLOB_STORE_ID;
  putMock.mockClear();
  headMock.mockClear();
  delMock.mockClear();
  copyMock.mockClear();
  listMock.mockClear();
  createMultipartUploadMock.mockClear();
  uploadPartMock.mockClear();
  completeMultipartUploadMock.mockClear();
  getMock.mockClear();
  issueSignedTokenMock.mockClear();
  presignUrlMock.mockClear();
  globalThis.fetch = ((url: string | URL | Request) => {
    const u = typeof url === "string" ? url : url.toString();

    if (u.includes("/missing")) {
      return Promise.resolve(
        new Response(null, { status: 404, statusText: "Not Found" })
      );
    }

    return Promise.resolve(
      new Response("hello", {
        headers: { "Content-Type": "text/plain" },
        status: 200,
      })
    );
  }) as typeof fetch;
});

afterEach(() => {
  delete process.env.BLOB_READ_WRITE_TOKEN;
  delete process.env.VERCEL_OIDC_TOKEN;
  delete process.env.BLOB_STORE_ID;
  globalThis.fetch = originalFetch;
});

describe("vercel-blob adapter", () => {
  test("missing credentials throws at construction", () => {
    // No store id and no read-write token: OIDC needs a store id, so no
    // request header could supply a credential later. Fail at construction.
    delete process.env.BLOB_READ_WRITE_TOKEN;
    expect(() => vercelBlob()).toThrow(/missing credentials/iu);
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("an OIDC token with no store id (and no RW token) throws — partial config", () => {
    // OIDC needs a store id. With only `VERCEL_OIDC_TOKEN` and no RW token,
    // the adapter must surface this at construction.
    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.VERCEL_OIDC_TOKEN = "oidc-token";
    expect(() => vercelBlob()).toThrow(/credentials/iu);
    delete process.env.VERCEL_OIDC_TOKEN;
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("a store id alone defers the OIDC token to the SDK (Vercel Functions)", async () => {
    // On Vercel Functions the OIDC token arrives in the request's
    // `x-vercel-oidc-token` header, not `process.env`, so `BLOB_STORE_ID` is
    // all the adapter sees. It passes just the store id and lets
    // `@vercel/blob` read the token from the request context.
    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_STORE_ID = "abc123store";

    try {
      const files = new Files({ adapter: vercelBlob() });
      putMock.mockClear();
      await files.upload("a.txt", "hello");

      const opts = putMock.mock.calls[0]?.[2] as {
        oidcToken?: string;
        storeId?: string;
        token?: string;
      };

      expect(opts.storeId).toBe("abc123store");
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.token).toBeUndefined();
    } finally {
      delete process.env.BLOB_STORE_ID;
      process.env.BLOB_READ_WRITE_TOKEN = "test-token";
    }
  });

  test("upload calls blob.put with the right options", async () => {
    const files = new Files({ adapter: vercelBlob() });

    const result = await files.upload("a.txt", "hello", {
      cacheControl: "public, max-age=60",
      contentType: "text/plain",
    });

    expect(result.key).toBe("a.txt");
    expect(putMock).toHaveBeenCalledTimes(1);
    const [firstPutCall] = putMock.mock.calls;

    if (!firstPutCall) {
      throw new Error("expected put to have been called");
    }

    const [path, , opts] = firstPutCall;
    expect(path).toBe("a.txt");

    const o = opts as {
      access: string;
      addRandomSuffix: boolean;
      cacheControlMaxAge?: number;
      contentType?: string;
    };

    expect(o.access).toBe("public");
    expect(o.addRandomSuffix).toBe(false);
    expect(o.cacheControlMaxAge).toBe(60);
    expect(o.contentType).toBe("text/plain");
  });

  test("cacheControl max-age=0 is forwarded, not dropped", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await files.upload("a.txt", "hello", { cacheControl: "max-age=0" });
    const opts = putMock.mock.calls[0]?.[2];
    expect((opts as { cacheControlMaxAge?: number }).cacheControlMaxAge).toBe(
      0
    );
  });

  test("cacheControl without max-age throws before any provider call", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await expect(
      files.upload("a.txt", "hello", { cacheControl: "no-store" })
    ).rejects.toMatchObject({
      code: "Unsupported",
      message: expect.stringMatching(/cacheControl.*no-store/u),
      permanent: true,
    });
    expect(putMock).not.toHaveBeenCalled();
  });

  test("forwards blob.put progress to onProgress", async () => {
    putMock.mockImplementationOnce(
      (pathname: string, _body: unknown, opts: unknown) => {
        const { onUploadProgress } = opts as {
          onUploadProgress?: (e: {
            loaded: number;
            total: number;
            percentage: number;
          }) => void;
        };

        onUploadProgress?.({ loaded: 2, percentage: 40, total: 5 });
        onUploadProgress?.({ loaded: 5, percentage: 100, total: 5 });

        return Promise.resolve({
          contentDisposition: "",
          contentType: "text/plain",
          downloadUrl: `https://blob.test/${pathname}?download=1`,
          etag: `"etag-${pathname}"`,
          pathname,
          url: `https://blob.test/${pathname}`,
        });
      }
    );
    const files = new Files({ adapter: vercelBlob() });
    const events: { loaded: number; total?: number }[] = [];
    await files.upload("a.txt", "hello", {
      onProgress: (p) => events.push(p),
    });
    expect(events).toEqual([
      { loaded: 2, total: 5 },
      { loaded: 5, total: 5 },
    ]);
  });

  test("upload forwards signals to blob.put", async () => {
    const { signal } = new AbortController();
    const files = new Files({ adapter: vercelBlob() });

    await files.upload("a.txt", "hello", { signal });

    const [call] = putMock.mock.calls;
    expect(call).toBeDefined();
    const opts = call?.[2] as { abortSignal?: AbortSignal } | undefined;
    expect(opts?.abortSignal).toBe(signal);
  });

  test("head returns metadata without polluting it with adapter URLs", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const info = await files.head("a.txt");
    expect(info.key).toBe("a.txt");
    expect(info.size).toBe(5);
    expect(info.etag).toBe('"etag-a.txt"');
    expect(info.metadata).toBeUndefined();
    expect(info).not.toHaveProperty("text");
  });

  test("head forwards signals to blob.head", async () => {
    const { signal } = new AbortController();
    const files = new Files({ adapter: vercelBlob() });

    await files.head("a.txt", { signal });

    const [call] = headMock.mock.calls;
    expect(call).toBeDefined();
    const opts = call?.[1] as { abortSignal?: AbortSignal } | undefined;
    expect(opts?.abortSignal).toBe(signal);
  });

  test("delete delegates to blob.del", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await files.delete("a.txt");
    expect(delMock).toHaveBeenCalledTimes(1);
    const [firstDelCall] = delMock.mock.calls;

    if (!firstDelCall) {
      throw new Error("expected del to have been called");
    }

    const [delArg] = firstDelCall;
    expect(delArg).toBe("a.txt");
  });

  test("delete forwards signals to blob.del", async () => {
    const { signal } = new AbortController();
    const files = new Files({ adapter: vercelBlob() });

    await files.delete("a.txt", { signal });

    const opts = delMock.mock.calls[0]?.[1] as
      | { abortSignal?: AbortSignal }
      | undefined;

    expect(opts?.abortSignal).toBe(signal);
  });

  test("copy forwards signals to blob.copy", async () => {
    const { signal } = new AbortController();
    const files = new Files({ adapter: vercelBlob() });

    await files.copy("a.txt", "b.txt", { signal });

    const opts = copyMock.mock.calls[0]?.[2] as
      | { abortSignal?: AbortSignal }
      | undefined;

    expect(opts?.abortSignal).toBe(signal);
  });

  test("copy delegates to blob.copy", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await files.copy("a.txt", "b.txt");
    expect(copyMock).toHaveBeenCalledTimes(1);
    const [firstCopyCall] = copyMock.mock.calls;

    if (!firstCopyCall) {
      throw new Error("expected copy to have been called");
    }

    const [fromArg, toArg] = firstCopyCall;
    expect(fromArg).toBe("a.txt");
    expect(toArg).toBe("b.txt");
  });

  test("copy carries the source's content type and cache max-age over", async () => {
    headMock.mockImplementationOnce((pathname: string) =>
      Promise.resolve({
        cacheControl: "public, max-age=3600",
        contentDisposition: "",
        contentType: "application/pdf",
        downloadUrl: `https://blob.test/${pathname}?download=1`,
        etag: '"src"',
        pathname,
        size: 5,
        uploadedAt: new Date(),
        url: `https://blob.test/${pathname}`,
      })
    );
    const files = new Files({ adapter: vercelBlob() });
    await files.copy("report.pdf", "copy.bin");
    expect(headMock.mock.calls[0]?.[0]).toBe("report.pdf");
    expect(copyMock.mock.calls[0]?.[2]).toMatchObject({
      cacheControlMaxAge: 3600,
      contentType: "application/pdf",
    });
  });

  test("copy omits the cache max-age when the source reports none", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await files.copy("a.txt", "b.txt");
    const opts = copyMock.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(opts.contentType).toBe("text/plain");
    expect("cacheControlMaxAge" in opts).toBe(false);
  });

  test("copy of a missing source is NotFound without calling blob.copy", async () => {
    headMock.mockImplementationOnce(() =>
      Promise.reject(new BlobNotFoundError())
    );
    const files = new Files({ adapter: vercelBlob() });
    await expect(files.copy("gone.txt", "b.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
    expect(copyMock).not.toHaveBeenCalled();
  });

  test("a public download fetches the blob URL keyed to the head()'s ETag", async () => {
    const seen: string[] = [];
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      seen.push(String(url));
      const ranged = new Headers(init?.headers).has("range");

      return Promise.resolve(
        new Response("hello", { status: ranged ? 206 : 200 })
      );
    }) as typeof fetch;
    const files = new Files({ adapter: vercelBlob() });
    await files.download("a.txt");
    await files.download("a.txt", { as: "stream", range: { start: 1 } });
    const expected = new URL("https://blob.test/a.txt");
    expected.searchParams.set("v", '"etag-a.txt"');
    expect(seen).toEqual([expected.toString(), expected.toString()]);
  });

  test("list maps blobs into FileInfo items", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const out = await files.list({ prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
  });

  test("list with a delimiter requests folded mode and maps folders", async () => {
    listMock.mockImplementationOnce((opts?: unknown) => {
      expect((opts as { mode?: string }).mode).toBe("folded");

      return Promise.resolve({
        blobs: [
          {
            downloadUrl: "https://blob.test/a/1.txt?download=1",
            etag: '"etag-a/1.txt"',
            pathname: "a/1.txt",
            size: 1,
            uploadedAt: new Date(),
            url: "https://blob.test/a/1.txt",
          },
        ],
        cursor: undefined,
        folders: ["a/b/", "a/c/"],
        hasMore: false,
      });
    });
    const files = new Files({ adapter: vercelBlob() });
    const out = await files.list({ delimiter: "/", prefix: "a/" });
    expect(out.items.map((i) => i.key)).toEqual(["a/1.txt"]);
    expect(out.prefixes).toEqual(["a/b/", "a/c/"]);
  });

  test("vercel-blob only supports the / delimiter", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await expect(files.list({ delimiter: "|" })).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  test("download forwards signals to fetch on public blobs", async () => {
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      void url;
      seenSignal = init?.signal ?? undefined;

      return Promise.resolve(new Response("hello", { status: 200 }));
    }) as typeof fetch;
    const files = new Files({ adapter: vercelBlob() });

    await files.download("a.txt", { signal: controller.signal });

    expect(seenSignal).toBeDefined();
    expect(seenSignal).not.toBe(controller.signal);
    controller.abort(new Error("stop"));
    expect(seenSignal?.aborted).toBe(true);
  });

  test("download forwards a Range header and reports the slice on public blobs", async () => {
    let seenRange: string | null | undefined;
    globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
      void url;
      seenRange = new Headers(init?.headers).get("range");

      return Promise.resolve(
        new Response("234", {
          headers: { "content-length": "3" },
          status: 206,
        })
      );
    }) as typeof fetch;
    const files = new Files({ adapter: vercelBlob() });
    const got = await files.download("a.txt", { range: { end: 4, start: 2 } });
    expect(seenRange).toBe("bytes=2-4");
    expect(await got.text()).toBe("234");
    expect(got.size).toBe(3);
  });

  test("download (stream) with a range reports the slice length", async () => {
    globalThis.fetch = ((_url: string | URL | Request) =>
      Promise.resolve(
        new Response("789", { headers: { "content-length": "3" }, status: 206 })
      )) as typeof fetch;
    const files = new Files({ adapter: vercelBlob() });

    const got = await files.download("a.txt", {
      as: "stream",
      range: { start: 7 },
    });

    expect(got.size).toBe(3);
  });

  test("a download whose range is ignored cancels the response body", async () => {
    const { response, state } = unrangedResponse();
    globalThis.fetch = (() =>
      Promise.resolve(response)) as unknown as typeof fetch;
    const files = new Files({ adapter: vercelBlob() });

    await expect(
      files.download("a.txt", { range: { end: 1, start: 0 } })
    ).rejects.toThrow(/ignored the requested byte range/u);
    expect(state.cancelled).toBe(true);
  });

  test("public adapter advertises range support; private does not", () => {
    expect(new Files({ adapter: vercelBlob() }).capabilities.rangeRead).toBe(
      true
    );
    expect(
      new Files({ adapter: vercelBlob({ access: "private" }) }).capabilities
        .rangeRead
    ).toBe(false);
  });

  test("declares the access-independent capabilities", () => {
    for (const access of ["public", "private"] as const) {
      expect(
        new Files({ adapter: vercelBlob({ access }) }).capabilities
      ).toMatchObject({
        cacheControl: true,
        delimiter: "slash",
        metadata: false,
        resumable: true,
        serverSideCopy: true,
        uploadProgress: true,
      });
    }
  });

  test("url returns the blob's public URL via head() when token has no storeId", async () => {
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();
    const url = await files.url("a.txt");
    expect(url).toBe("https://blob.test/a.txt");
    expect(headMock).toHaveBeenCalledTimes(1);
  });

  test("url derives URL from storeId without a round trip when addRandomSuffix is false", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_random";
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();
    const url = await files.url("a.txt");
    expect(url).toBe(
      "https://abc123store.public.blob.vercel-storage.com/a.txt"
    );
    expect(headMock).not.toHaveBeenCalled();
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("url re-resolves a rotated environment read-write token", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_initialstore_random";
    const files = new Files({ adapter: vercelBlob() });

    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_rotatedstore_random";
    headMock.mockClear();
    const url = await files.url("a.txt");

    expect(url).toBe(
      "https://rotatedstore.public.blob.vercel-storage.com/a.txt"
    );
    expect(headMock).not.toHaveBeenCalled();
  });

  test("url encodes special characters in the key on the storeId fast path", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_random";
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();
    const url = await files.url("my file?q#frag");
    expect(url).toBe(
      "https://abc123store.public.blob.vercel-storage.com/my%20file%3Fq%23frag"
    );
    expect(headMock).not.toHaveBeenCalled();
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("url falls back to head() when token format is unfamiliar (e.g. version segment added)", async () => {
    // Hypothetical future token shape with a version prefix segment after
    // `vercel_blob_rw_`. Old code naively grabbed split('_')[3] and would
    // treat 'v2' as the storeId. We must fall back instead.
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_v2_abc123store_random";
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();
    const url = await files.url("a.txt");
    expect(url).toBe("https://blob.test/a.txt");
    expect(headMock).toHaveBeenCalledTimes(1);
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("url falls back to head() when token doesn't have the vercel_blob_rw_ prefix", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "custom_token_shape_x";
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();
    const url = await files.url("a.txt");
    expect(url).toBe("https://blob.test/a.txt");
    expect(headMock).toHaveBeenCalledTimes(1);
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("url falls back to head() when addRandomSuffix is true (pathname unknown)", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_random";

    const files = new Files({
      adapter: vercelBlob({ addRandomSuffix: true }),
    });

    headMock.mockClear();
    const url = await files.url("a.txt");
    expect(url).toBe("https://blob.test/a.txt");
    expect(headMock).toHaveBeenCalledTimes(1);
    process.env.BLOB_READ_WRITE_TOKEN = "test-token";
  });

  test("url with responseContentDisposition throws Unsupported (no Content-Disposition primitive)", async () => {
    const files = new Files({ adapter: vercelBlob() });

    try {
      await files.url("a.txt", { responseContentDisposition: "attachment" });
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Unsupported");
      expect((error as FilesError).message).toMatch(
        /responseContentDisposition|signing primitive/u
      );
    }

    await expectDispositionRefusal(
      files.url("a.txt", { responseContentDisposition: "attachment" })
    );
  });

  test("public url() never issues a signed token", async () => {
    // Public blobs are reachable by anyone already; a presigned copy would
    // add a control-API round trip without restricting anything.
    const files = new Files({ adapter: vercelBlob() });
    await files.url("a.txt");
    expect(issueSignedTokenMock).not.toHaveBeenCalled();
    expect(presignUrlMock).not.toHaveBeenCalled();
  });

  test("public url() refuses an explicit expiresIn as Unsupported", async () => {
    // A permanent CDN URL can't honor an expiry, so the core gate refuses it
    // rather than handing back a link that silently never expires.
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockClear();

    const err = await files
      .url("a.txt", { expiresIn: 60 })
      .catch((error: unknown) => error);

    expect(err).toBeInstanceOf(FilesError);
    expect((err as FilesError).code).toBe("Unsupported");
    expect(headMock).not.toHaveBeenCalled();
    expect(issueSignedTokenMock).not.toHaveBeenCalled();
  });

  test("public mode reports signedUrl unsupported; private mode supported", () => {
    expect(new Files({ adapter: vercelBlob() }).capabilities.signedUrl).toEqual(
      {
        contentType: false,
        disposition: false,
        expiry: "none",
        supported: false,
      }
    );
    expect(
      new Files({ adapter: vercelBlob({ access: "private" }) }).capabilities
        .signedUrl
    ).toEqual({
      contentType: false,
      disposition: false,
      expiry: "exact",
      supported: true,
    });
  });

  test("publicUrl is true in public mode only", () => {
    expect(new Files({ adapter: vercelBlob() }).capabilities.publicUrl).toBe(
      true
    );
    expect(
      new Files({ adapter: vercelBlob({ access: "public" }) }).capabilities
        .publicUrl
    ).toBe(true);
    expect(
      new Files({ adapter: vercelBlob({ access: "private" }) }).capabilities
        .publicUrl
    ).toBe(false);
  });

  test("both modes report direct presigned uploads with CDN-enforced limits", () => {
    for (const access of ["public", "private"] as const) {
      expect(
        new Files({ adapter: vercelBlob({ access }) }).capabilities.signedUpload
      ).toEqual({ contentType: true, maxSize: true, supported: true });
    }
  });

  describe("signedUploadUrl", () => {
    test("mints a presigned PUT scoped to the key and expiring with the URL", async () => {
      const files = new Files({ adapter: vercelBlob() });
      const before = Date.now();

      const signed = await files.signedUploadUrl("uploads/a.txt", {
        expiresIn: 600,
      });

      const after = Date.now();
      expect(signed).toEqual({
        method: "PUT",
        url: "https://presigned.example.com/public/put/uploads/a.txt?sig=abc",
      });
      const issued = firstIssueCall();
      expect(issued.pathname).toBe("uploads/a.txt");
      expect(issued.operations).toEqual(["put"]);
      expect(issued.token).toBe("test-token");
      expect(issued.allowedContentTypes).toBeUndefined();
      expect(issued.maximumSizeInBytes).toBeUndefined();
      expectValidUntilNear(issued.validUntil, before, after, 600);
      const { opts, token } = firstPresignCall();
      expect(token).toMatchObject({
        clientSigningToken: "client-signing-token",
        delegationToken: "delegation-token",
      });
      expect(opts).toEqual({
        access: "public",
        addRandomSuffix: false,
        allowOverwrite: true,
        operation: "put",
        pathname: "uploads/a.txt",
        validUntil: issued.validUntil,
      });
    });

    test("binds contentType and maxSize into both the token and the URL", async () => {
      const files = new Files({ adapter: vercelBlob() });

      const signed = await files.signedUploadUrl("a.png", {
        contentType: "image/png",
        expiresIn: 60,
        maxSize: 1024,
      });

      expect(signed).toEqual({
        headers: { "Content-Type": "image/png" },
        method: "PUT",
        url: "https://presigned.example.com/public/put/a.png?sig=abc",
      });
      const issued = firstIssueCall();
      expect(issued.allowedContentTypes).toEqual(["image/png"]);
      expect(issued.maximumSizeInBytes).toBe(1024);
      const { opts } = firstPresignCall();
      expect(opts.allowedContentTypes).toEqual(["image/png"]);
      expect(opts.maximumSizeInBytes).toBe(1024);
    });

    test("uses the adapter's access mode and suffix/overwrite settings", async () => {
      const files = new Files({
        adapter: vercelBlob({
          access: "private",
          addRandomSuffix: true,
          allowOverwrite: false,
        }),
      });

      const signed = await files.signedUploadUrl("a.txt", { expiresIn: 60 });
      expect(signed.url).toBe(
        "https://presigned.example.com/private/put/a.txt?sig=abc"
      );
      const { opts } = firstPresignCall();
      expect(opts.access).toBe("private");
      expect(opts.addRandomSuffix).toBe(true);
      expect(opts.allowOverwrite).toBe(false);
    });

    test("minSize: 0 is accepted (the gateway's default)", async () => {
      const files = new Files({ adapter: vercelBlob() });
      await files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 0 });
      expect(issueSignedTokenMock).toHaveBeenCalledTimes(1);
    });

    test("a positive minSize fails closed", async () => {
      const files = new Files({ adapter: vercelBlob() });

      try {
        await files.signedUploadUrl("a.txt", { expiresIn: 60, minSize: 1 });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Unsupported");
        expect((error as FilesError).message).toMatch(/minSize/u);
      }

      expect(issueSignedTokenMock).not.toHaveBeenCalled();
    });

    test("forwards the abort signal to issueSignedToken", async () => {
      const files = new Files({ adapter: vercelBlob() });
      const controller = new AbortController();
      await files.signedUploadUrl("a.txt", {
        expiresIn: 60,
        signal: controller.signal,
      });
      expect(firstIssueCall().abortSignal).toBeInstanceOf(AbortSignal);
    });

    test("maps a rejected token issue to a FilesError", async () => {
      issueSignedTokenMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { status: 403 }))
      );
      const files = new Files({ adapter: vercelBlob() });

      try {
        await files.signedUploadUrl("a.txt", { expiresIn: 60 });
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });
  });

  test("download fetches the blob URL and returns its body", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const got = await files.download("a.txt");
    expect(await got.text()).toBe("hello");
    expect(got.size).toBe(5);
    expect(got.type).toBe("text/plain");
  });

  test("download as stream returns a streaming StoredFile", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const got = await files.download("a.txt", { as: "stream" });
    const reader = got.stream().getReader();
    let total = 0;

    while (true) {
      // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
      const { value, done } = await reader.read();

      if (done) {
        break;
      }

      if (value) {
        total += value.byteLength;
      }
    }

    expect(total).toBe(5);
  });

  test("download maps non-OK responses to FilesError (404 → NotFound)", async () => {
    headMock.mockImplementationOnce((pathname: string) =>
      Promise.resolve({
        cacheControl: "",
        contentDisposition: "",
        contentType: "text/plain",
        downloadUrl: `https://blob.test/missing/${pathname}?download=1`,
        etag: "",
        pathname,
        size: 0,
        uploadedAt: new Date(),
        url: `https://blob.test/missing/${pathname}`,
      })
    );
    const files = new Files({ adapter: vercelBlob() });

    try {
      await files.download("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("NotFound");
    }
  });

  test("download classifies non-OK statuses with the standard buckets", async () => {
    const files = new Files({ adapter: vercelBlob(), retries: 0 });

    for (const [status, code] of [
      [401, "Unauthorized"],
      [403, "Unauthorized"],
      [409, "Conflict"],
      [412, "Conflict"],
      [503, "Provider"],
    ] as const) {
      globalThis.fetch = (() =>
        Promise.resolve(
          new Response(null, { status, statusText: "x" })
        )) as unknown as typeof fetch;
      // oxlint-disable-next-line no-await-in-loop -- each status is checked in turn.
      await expect(files.download("a.txt")).rejects.toMatchObject({ code });
    }

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(null, { status: 500 })
      )) as unknown as typeof fetch;
    await expect(files.download("a.txt")).rejects.toMatchObject({
      code: "Provider",
      message: "vercel-blob: download failed for a.txt (HTTP 500).",
    });
  });

  test("upload computes size for Uint8Array, ArrayBuffer, ArrayBufferView, Blob, string", async () => {
    const adapter = vercelBlob();
    const u8 = await adapter.upload("u8.bin", new Uint8Array([1, 2, 3]));
    expect(u8.size).toBe(3);

    const ab = await adapter.upload(
      "ab.bin",
      new Uint8Array([1, 2, 3, 4]).buffer
    );

    expect(ab.size).toBe(4);

    const view = await adapter.upload(
      "v.bin",
      new DataView(new ArrayBuffer(8))
    );

    expect(view.size).toBe(8);

    const blobUpload = await adapter.upload(
      "b.bin",
      new Blob([new Uint8Array([1, 2])], { type: "image/png" })
    );

    expect(blobUpload.size).toBe(2);
    const str = await adapter.upload("s.txt", "hello");
    expect(str.size).toBe(5);
  });

  test("upload error is wrapped as FilesError", async () => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("oops"), { status: 500 }))
    );

    try {
      await files.upload("a.txt", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("oops");
    }
  });

  test("a non-Error rejection maps to a Provider error with the default message", async () => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() =>
      // oxlint-disable-next-line prefer-promise-reject-errors -- models a transport that rejects with a bare value.
      Promise.reject("socket hang up")
    );
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Provider",
      message: "vercel-blob error",
    });
  });

  test("real SDK errors carry no status and a generic name", () => {
    // The shape the adapter has to classify: only the class tells them apart.
    const error = new BlobNotFoundError();
    expect(error.name).toBe("Error");
    expect("status" in error).toBe(false);
  });

  test("head error: a real BlobNotFoundError maps to NotFound", async () => {
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockImplementationOnce(() =>
      Promise.reject(new BlobNotFoundError())
    );
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "NotFound",
      message: "Vercel Blob: The requested blob does not exist",
    });
  });

  test("head error: name BlobNotFoundError still maps to NotFound (fallback)", async () => {
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockImplementationOnce(() =>
      Promise.reject(
        Object.assign(new Error("nope"), { name: "BlobNotFoundError" })
      )
    );
    await expect(files.head("a.txt")).rejects.toMatchObject({
      code: "NotFound",
    });
  });

  test("exists returns true for present blobs and false for a real BlobNotFoundError", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await expect(files.exists("a.txt")).resolves.toBe(true);

    headMock.mockImplementationOnce(() =>
      Promise.reject(new BlobNotFoundError())
    );
    await expect(files.exists("missing.txt")).resolves.toBe(false);
  });

  test("exists rethrows a real BlobAccessError as Unauthorized", async () => {
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockImplementationOnce(() =>
      Promise.reject(new BlobAccessError())
    );
    await expect(files.exists("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("exists rethrows non-NotFound errors from blob.head()", async () => {
    const files = new Files({ adapter: vercelBlob() });
    headMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("denied"), { status: 403 }))
    );
    await expect(files.exists("a.txt")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test.each([
    ["BlobClientTokenExpiredError", () => new BlobClientTokenExpiredError()],
    ["BlobPathnameMismatchError", () => new BlobPathnameMismatchError("x")],
    ["BlobStoreSuspendedError", () => new BlobStoreSuspendedError()],
  ])("a real %s maps to Unauthorized", async (_name, make) => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() => Promise.reject(make()));
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Unauthorized",
    });
  });

  test("an existing blob under allowOverwrite: false maps to Conflict", async () => {
    // Vercel reports it as `bad_request`; the SDK surfaces a bare BlobError.
    const files = new Files({
      adapter: vercelBlob({ allowOverwrite: false }),
    });

    putMock.mockImplementationOnce(() =>
      Promise.reject(
        new BlobError(
          "This blob already exists, use `allowOverwrite: true` if you want to overwrite it. Or `addRandomSuffix: true` to generate a unique filename."
        )
      )
    );
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("a real BlobPreconditionFailedError maps to Conflict", async () => {
    const files = new Files({ adapter: vercelBlob() });
    copyMock.mockImplementationOnce(() =>
      Promise.reject(new BlobPreconditionFailedError())
    );
    await expect(files.copy("a.txt", "b.txt")).rejects.toMatchObject({
      code: "Conflict",
    });
  });

  test("other bad requests stay Provider", async () => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() =>
      Promise.reject(new BlobError("Bad request"))
    );
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Provider",
      permanent: false,
    });
  });

  test.each([
    [
      "BlobContentTypeNotAllowedError",
      () => new BlobContentTypeNotAllowedError("x"),
    ],
    ["BlobFileTooLargeError", () => new BlobFileTooLargeError("x")],
    ["BlobStoreNotFoundError", () => new BlobStoreNotFoundError()],
  ])("a real %s is a permanent Provider error", async (_name, make) => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() => Promise.reject(make()));
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Provider",
      permanent: true,
    });
  });

  test("a real BlobServiceNotAvailable stays a retryable Provider error", async () => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() =>
      Promise.reject(new BlobServiceNotAvailable())
    );
    await expect(files.upload("a.txt", "x")).rejects.toMatchObject({
      code: "Provider",
      permanent: false,
    });
  });

  test("a real BlobRequestAbortedError is flagged aborted", async () => {
    const files = new Files({ adapter: vercelBlob() });
    delMock.mockImplementationOnce(() =>
      Promise.reject(new BlobRequestAbortedError())
    );
    await expect(files.delete("a.txt")).rejects.toMatchObject({
      aborted: true,
      code: "Provider",
    });
  });

  test("upload error: status 409 maps to Conflict", async () => {
    const files = new Files({ adapter: vercelBlob() });
    putMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("conflict"), { status: 409 }))
    );

    try {
      await files.upload("a.txt", "x");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Conflict");
    }
  });

  test("delete error: status 403 maps to Unauthorized", async () => {
    const files = new Files({ adapter: vercelBlob() });
    delMock.mockImplementationOnce(() =>
      Promise.reject(Object.assign(new Error("denied"), { status: 403 }))
    );

    try {
      await files.delete("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Unauthorized");
    }
  });

  test("copy error is mapped to FilesError", async () => {
    const files = new Files({ adapter: vercelBlob() });
    copyMock.mockImplementationOnce(() =>
      Promise.reject(new Error("copy failed"))
    );

    try {
      await files.copy("a.txt", "b.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("copy failed");
    }
  });

  test("url throws Provider when the head response has no public URL", async () => {
    headMock.mockImplementationOnce((pathname: string) =>
      Promise.resolve({
        cacheControl: "",
        contentDisposition: "",
        contentType: "text/plain",
        downloadUrl: "",
        etag: "",
        pathname,
        size: 0,
        uploadedAt: new Date(),
        url: "",
      })
    );
    const files = new Files({ adapter: vercelBlob() });

    try {
      await files.url("a.txt");
      throw new Error("should have thrown");
    } catch (error) {
      expect(error).toBeInstanceOf(FilesError);
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toMatch(/missing public URL/u);
    }
  });

  test("upload of ReadableStream body fetches authoritative size via head()", async () => {
    const adapter = vercelBlob();

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });

    headMock.mockClear();
    const result = await adapter.upload("s.bin", stream);
    // head() has the size and time Vercel stored; `put()` returns neither.
    expect(headMock).toHaveBeenCalledTimes(1);
    expect(result.size).toBe(5);
  });

  test("a stream upload ignores a lookup that finds another writer's blob", async () => {
    const mine = await putMock("s.bin", undefined);
    putMock.mockImplementationOnce(async (_pathname, body) => {
      await new Response(body as ReadableStream).arrayBuffer();

      return mine;
    });

    const theirs = await headMock("s.bin");
    headMock.mockImplementationOnce(() =>
      Promise.resolve({
        ...theirs,
        etag: '"theirs"',
        size: 38,
        uploadedAt: new Date(0),
      })
    );

    const result = await vercelBlob().upload(
      "s.bin",
      new Blob(["abc"]).stream()
    );

    expect(result).toMatchObject({ etag: mine.etag, size: 3 });
    expect(result.lastModified).not.toBe(0);
  });

  test("a stream upload survives a failed size lookup", async () => {
    // The blob has already been written when head() runs: failing the upload
    // there would report a stored blob as not uploaded (and, with a random
    // suffix, never tell the caller its key).
    const adapter = vercelBlob();

    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new Uint8Array([1, 2, 3]));
        c.close();
      },
    });

    const stored = await putMock("s.bin", undefined);
    putMock.mockImplementationOnce(async (_pathname, body) => {
      await new Response(body as ReadableStream).arrayBuffer();

      return stored;
    });
    headMock.mockImplementationOnce(() =>
      Promise.reject(new Error("head unavailable"))
    );
    const result = await adapter.upload("s.bin", stream);
    expect(result).toMatchObject({
      etag: '"etag-s.bin"',
      key: "s.bin",
      size: 3,
    });
  });

  test("a refused upload lets go of its source", async () => {
    putMock.mockImplementationOnce((_pathname, body) =>
      refuseUpload(body as ReadableStream<Uint8Array>)
    );
    const files = new Files({ adapter: vercelBlob(), retries: 0 });
    await expectSourceReleased((source) => files.upload("s.bin", source));
  });

  test("upload of known-size body skips the extra head() round trip", async () => {
    const adapter = vercelBlob();
    headMock.mockClear();
    const result = await adapter.upload("s.txt", "hello");
    expect(headMock).not.toHaveBeenCalled();
    expect(result.size).toBe(5);
    expect(result.etag).toBe('"etag-s.txt"');
  });

  test("list error is mapped to FilesError", async () => {
    const files = new Files({ adapter: vercelBlob() });
    listMock.mockImplementationOnce(() =>
      Promise.reject(new Error("list failed"))
    );

    try {
      await files.list();
      throw new Error("should have thrown");
    } catch (error) {
      expect((error as FilesError).code).toBe("Provider");
      expect((error as FilesError).message).toBe("list failed");
    }
  });

  test("download passes an AbortSignal so a hung CDN can't pin the call forever", async () => {
    const seenSignals: (AbortSignal | undefined)[] = [];
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(init?.signal ?? undefined);

      return Promise.resolve(
        new Response("hello", {
          headers: { "Content-Type": "text/plain" },
          status: 200,
        })
      );
    }) as typeof fetch;

    const files = new Files({
      adapter: vercelBlob({ downloadTimeoutMs: 1000 }),
    });

    await files.download("a.txt");
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]).toBeInstanceOf(AbortSignal);
  });

  test("download with downloadTimeoutMs=0 disables the AbortSignal", async () => {
    const seenSignals: (AbortSignal | undefined)[] = [];
    globalThis.fetch = ((_url: string | URL | Request, init?: RequestInit) => {
      seenSignals.push(init?.signal ?? undefined);

      return Promise.resolve(
        new Response("hello", {
          headers: { "Content-Type": "text/plain" },
          status: 200,
        })
      );
    }) as typeof fetch;

    const files = new Files({
      adapter: vercelBlob({ downloadTimeoutMs: 0 }),
    });

    await files.download("a.txt");
    expect(seenSignals).toHaveLength(1);
    expect(seenSignals[0]).toBeUndefined();
  });

  describe("private mode", () => {
    test("upload passes access: 'private' to blob.put", async () => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as { access: string };
      expect(opts.access).toBe("private");
    });

    test("copy passes access: 'private' to blob.copy", async () => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      await files.copy("a.txt", "b.txt");
      const [firstCall] = copyMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected copy to have been called");
      }

      const opts = firstCall[2] as { access: string };
      expect(opts.access).toBe("private");
    });

    test("download routes through blob.get and never hits the public URL", async () => {
      // Track public-URL fetches; the private path must not touch fetch().
      const fetchCalls: string[] = [];
      globalThis.fetch = ((url: string | URL | Request) => {
        fetchCalls.push(typeof url === "string" ? url : url.toString());

        return Promise.resolve(new Response("from-public-url"));
      }) as typeof fetch;
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      const got = await files.download("a.txt");
      expect(await got.text()).toBe("hello");
      expect(getMock).toHaveBeenCalledTimes(1);
      const [firstGet] = getMock.mock.calls;

      if (!firstGet) {
        throw new Error("expected get to have been called");
      }

      const [urlArg, getOpts] = firstGet;
      // The blob's own URL from head(), never the raw key: given a pathname,
      // `blob.get` builds the URL by concatenation and mangles `#` and `?`.
      expect(urlArg).toBe("https://blob.test/a.txt");
      const o = getOpts as { access: string; token: string; useCache: boolean };
      expect(o.access).toBe("private");
      // Origin read, so the body matches the fresh head() metadata.
      expect(o.useCache).toBe(false);
      expect(o.token).toBe("test-token");
      expect(fetchCalls).toEqual([]);
    });

    test("download as: 'stream' returns the blob.get stream without buffering", async () => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      const got = await files.download("a.txt", { as: "stream" });
      const reader = got.stream().getReader();
      let total = 0;

      while (true) {
        // eslint-disable-next-line no-await-in-loop -- stream reader pulls are inherently sequential
        const { value, done } = await reader.read();

        if (done) {
          break;
        }

        if (value) {
          total += value.byteLength;
        }
      }

      expect(total).toBe(5);
    });

    test("url mints a presigned GET scoped to the key with a 1h default expiry", async () => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      const before = Date.now();
      const url = await files.url("docs/a.txt");
      const after = Date.now();
      expect(url).toBe(
        "https://presigned.example.com/private/get/docs/a.txt?sig=abc"
      );
      const issued = firstIssueCall();
      expect(issued.pathname).toBe("docs/a.txt");
      expect(issued.operations).toEqual(["get"]);
      expect(issued.token).toBe("test-token");
      expectValidUntilNear(issued.validUntil, before, after, 3600);
      const { opts, token } = firstPresignCall();
      expect(token).toMatchObject({ delegationToken: "delegation-token" });
      expect(opts).toEqual({
        access: "private",
        operation: "get",
        pathname: "docs/a.txt",
        validUntil: issued.validUntil,
      });
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url honors per-call expiresIn over defaultUrlExpiresIn", async () => {
      const files = new Files({
        adapter: vercelBlob({ access: "private", defaultUrlExpiresIn: 120 }),
      });

      let before = Date.now();
      await files.url("a.txt");
      let after = Date.now();
      expectValidUntilNear(firstIssueCall().validUntil, before, after, 120);

      issueSignedTokenMock.mockClear();
      before = Date.now();
      await files.url("a.txt", { expiresIn: 30 });
      after = Date.now();
      expectValidUntilNear(firstIssueCall().validUntil, before, after, 30);
    });

    test("url signs even when the storeId fast path would otherwise apply", async () => {
      // The public fast path synthesizes a CDN URL from the storeId; private
      // mode must never hand that out because it 401s without credentials.
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_random";
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      const url = await files.url("a.txt");
      expect(url).toBe(
        "https://presigned.example.com/private/get/a.txt?sig=abc"
      );
      expect(firstIssueCall().token).toBe("vercel_blob_rw_abc123store_random");
      process.env.BLOB_READ_WRITE_TOKEN = "test-token";
    });

    test("url forwards the abort signal to issueSignedToken", async () => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      const controller = new AbortController();
      await files.url("a.txt", { signal: controller.signal });
      expect(firstIssueCall().abortSignal).toBeInstanceOf(AbortSignal);
    });

    test("url maps a rejected token issue to a FilesError", async () => {
      issueSignedTokenMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { status: 403 }))
      );
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });

      try {
        await files.url("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect(error).toBeInstanceOf(FilesError);
        expect((error as FilesError).code).toBe("Unauthorized");
      }

      expect(presignUrlMock).not.toHaveBeenCalled();
    });

    test("url with responseContentDisposition still throws on private blobs", async () => {
      // Presigned URLs carry no Content-Disposition override either.
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });

      try {
        await files.url("a.txt", { responseContentDisposition: "attachment" });
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Unsupported");
      }

      expect(issueSignedTokenMock).not.toHaveBeenCalled();
    });

    test.each(UNPRESIGNABLE_KEYS)(
      "url refuses %j before issuing a token: the presigned URL would name something else",
      async (key) => {
        const files = new Files({ adapter: vercelBlob({ access: "private" }) });

        const refused = {
          code: "Unsupported",
          message: expect.stringContaining(
            `vercel-blob: a signed URL can't address key ${JSON.stringify(key)}`
          ),
        };

        await expect(files.url(key)).rejects.toMatchObject(refused);
        await expect(files.url(key, { expiresIn: 60 })).rejects.toMatchObject(
          refused
        );
        expect(issueSignedTokenMock).not.toHaveBeenCalled();
        expect(presignUrlMock).not.toHaveBeenCalled();
      }
    );

    test.each(PRESIGNABLE_KEYS)("url still signs %j", async (key) => {
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      expect(await files.url(key)).toBe(
        `https://presigned.example.com/private/get/${key}?sig=abc`
      );
    });

    test("a public store's url() is unaffected: it encodes the key itself", async () => {
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_random";
      const files = new Files({ adapter: vercelBlob() });
      expect(await files.url("reports/Invoice #42.pdf")).toBe(
        "https://abc123store.public.blob.vercel-storage.com/reports/Invoice%20%2342.pdf"
      );
    });

    test("download maps blob.get rejection with status 404 to NotFound", async () => {
      getMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("nope"), { status: 404 }))
      );
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });

      try {
        await files.download("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("download maps blob.get rejection with status 403 to Unauthorized", async () => {
      getMock.mockImplementationOnce(() =>
        Promise.reject(Object.assign(new Error("denied"), { status: 403 }))
      );
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });

      try {
        await files.download("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("Unauthorized");
      }
    });

    test("download maps a 304 (or null) blob.get response to NotFound", async () => {
      // Defensive: blob.get can resolve to null or to a non-200 statusCode.
      // Either case means we cannot return a body, so surface NotFound rather
      // than constructing a StoredFile with a null stream.
      getMock.mockImplementationOnce(() => Promise.resolve(null));
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });

      try {
        await files.download("a.txt");
        throw new Error("should have thrown");
      } catch (error) {
        expect((error as FilesError).code).toBe("NotFound");
      }
    });

    test("default access is 'public' (existing put calls still pass access: 'public')", async () => {
      // Backward-compat regression guard: omitting `access` must keep the
      // existing public behavior.
      const files = new Files({ adapter: vercelBlob() });
      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as { access: string };
      expect(opts.access).toBe("public");
    });
  });

  describe("OIDC mode", () => {
    test("constructs successfully with OIDC env vars and no read-write token", () => {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      expect(() => vercelBlob()).not.toThrow();
    });

    test("upload passes the storeId and leaves the env OIDC token to the SDK", async () => {
      // The SDK reads the token itself: the request's x-vercel-oidc-token
      // header first, then VERCEL_OIDC_TOKEN, refreshing an expired local one.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });
      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as AuthOpts;
      expect(opts.token).toBeUndefined();
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.storeId).toBe("abc123store");
    });

    test("never pins a rotating env OIDC token", async () => {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-before-rotation";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });

      process.env.VERCEL_OIDC_TOKEN = "oidc-after-rotation";
      await files.upload("a.txt", "hello");

      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      // The SDK reads the rotated token on the call; nothing captured the old one.
      const opts = firstCall[2] as AuthOpts;
      expect(opts.token).toBeUndefined();
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.storeId).toBe("abc123store");
    });

    test("explicit oidcToken without storeId throws — no silent RW-token fallback", () => {
      // A caller who explicitly passes `oidcToken` is asking for OIDC. With
      // no resolvable storeId, the adapter must not quietly fall back to the
      // RW token sitting in the env (set by beforeEach) — that would swap the
      // auth scheme out from under them. Mirrors upstream, which throws here.
      expect(() => vercelBlob({ oidcToken: "explicit-oidc" })).toThrow(
        /storeId/iu
      );
      expect(() => vercelBlob({ oidcToken: "explicit-oidc" })).toThrow(
        expect.objectContaining({ code: "Invalid" })
      );
    });

    test("a store id that disappears from the env fails a resumable upload as Invalid", async () => {
      process.env.BLOB_STORE_ID = "abc123store";
      const adapter = vercelBlob({ oidcToken: "explicit-oidc" });
      delete process.env.BLOB_STORE_ID;
      const driver = adapter.resumableUpload?.("big.bin", {});

      if (driver?.mode !== "parts") {
        throw new Error("expected a parts driver");
      }

      await expect(
        driver.begin({ contentType: "text/plain", total: 1 })
      ).rejects.toMatchObject({ code: "Invalid" });
    });

    test("explicit oidcToken + storeId options work without any env vars", async () => {
      delete process.env.BLOB_READ_WRITE_TOKEN;

      const files = new Files({
        adapter: vercelBlob({
          oidcToken: "explicit-oidc",
          storeId: "explicit-store-id",
        }),
      });

      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as AuthOpts;
      expect(opts.token).toBeUndefined();
      expect(opts.oidcToken).toBe("explicit-oidc");
      expect(opts.storeId).toBe("explicit-store-id");
    });

    test("explicit token option wins over OIDC env vars (matches SDK resolution order)", async () => {
      // SDK contract: an explicit `token` always wins, including over OIDC.
      // Failing this would silently swap the auth scheme out from under a
      // caller that deliberately passed `token`.
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";

      const files = new Files({
        adapter: vercelBlob({ token: "explicit-rw-token" }),
      });

      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as AuthOpts;
      expect(opts.token).toBe("explicit-rw-token");
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.storeId).toBeUndefined();
    });

    test("BLOB_STORE_ID leaves the choice to the SDK even with BLOB_READ_WRITE_TOKEN and no env OIDC token", async () => {
      // A Vercel Function's environment: the store id and a read-write token,
      // with the OIDC token only in the request header. Passing the env RW
      // token as `token` would make it outrank that header token, so the
      // adapter passes just the store id. `@vercel/blob` uses the request's
      // OIDC token, and falls back to BLOB_READ_WRITE_TOKEN itself when there
      // is none.
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_secret";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });
      await files.upload("a.txt", "hello");
      await files.head("a.txt");

      for (const opts of [
        putMock.mock.calls.at(-1)?.[2],
        headMock.mock.calls.at(-1)?.[1],
      ]) {
        assertOidc(opts as AuthOpts | undefined);
      }
    });

    test("an explicit storeId option is passed to the SDK, not the env RW token", async () => {
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_secret";

      const files = new Files({
        adapter: vercelBlob({ storeId: "store_abc123store" }),
      });

      await files.delete("a.txt");
      const opts = delMock.mock.calls.at(-1)?.[1] as AuthOpts;
      expect(opts.token).toBeUndefined();
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.storeId).toBe("store_abc123store");
    });

    test("a store id with no token anywhere throws missing credentials on first use, not at construction", async () => {
      // On Vercel Functions the token exists only inside a request, so
      // construction can't tell "no token yet" from "no token ever". The
      // check happens per call: `@vercel/blob` finds nothing and throws, and
      // the adapter reports it as its own missing-credentials error, flagged
      // permanent so `retries` doesn't re-issue it.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob(), retries: 2 });

      const sdkError = new BlobError(
        "No blob credentials found. Pass a `token` option, set `BLOB_READ_WRITE_TOKEN`, or use `oidcToken` (or `VERCEL_OIDC_TOKEN`) with `storeId` or `BLOB_STORE_ID`."
      );

      headMock.mockRejectedValueOnce(sdkError);
      const thrown = await files.head("a.txt").catch((error: unknown) => error);
      expect(thrown).toBeInstanceOf(FilesError);
      expect(thrown).toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(
          /^vercelBlob adapter: missing credentials/u
        ),
        permanent: true,
      });
      expect((thrown as FilesError).cause).toBe(sdkError);
      expect(headMock).toHaveBeenCalledTimes(1);
    });

    test("missing credentials surfaces at operation time once the env is emptied", async () => {
      // Environment credentials are re-resolved per call, so one that
      // disappears after construction fails the next operation, before any
      // provider call.
      const files = new Files({ adapter: vercelBlob() });
      delete process.env.BLOB_READ_WRITE_TOKEN;
      await expect(files.upload("a.txt", "hello")).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/missing credentials/u),
        permanent: true,
      });
      expect(putMock).not.toHaveBeenCalled();
    });

    test("explicit oidcToken whose store id disappears throws per call — still no RW fallback", async () => {
      process.env.BLOB_STORE_ID = "abc123store";

      const files = new Files({
        adapter: vercelBlob({ oidcToken: "explicit-oidc" }),
      });

      delete process.env.BLOB_STORE_ID;
      // BLOB_READ_WRITE_TOKEN is still set (beforeEach); it must not be used.
      await expect(files.upload("a.txt", "hello")).rejects.toMatchObject({
        code: "Invalid",
        message: expect.stringMatching(/storeId/u),
        permanent: true,
      });
      expect(putMock).not.toHaveBeenCalled();
    });

    test("public url() builds from BLOB_STORE_ID with no token in the env", async () => {
      // The Vercel Functions case: the OIDC token only exists per request,
      // but a public URL needs no credential, so it's built from the store id
      // without a round trip or a missing-credentials error.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.BLOB_STORE_ID = "store_abc123store";
      const files = new Files({ adapter: vercelBlob() });
      const url = await files.url("docs/a b.txt");
      expect(url).toBe(
        "https://abc123store.public.blob.vercel-storage.com/docs/a%20b.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("OIDC env vars beat BLOB_READ_WRITE_TOKEN env var when both are set", async () => {
      // No explicit option overrides — OIDC takes precedence over the
      // legacy env token. Mirrors the upstream SDK behavior so a project
      // that ships both env vars actually gets the rotating credential.
      process.env.BLOB_READ_WRITE_TOKEN = "test-token";
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });
      await files.upload("a.txt", "hello");
      const [firstCall] = putMock.mock.calls;

      if (!firstCall) {
        throw new Error("expected put to have been called");
      }

      const opts = firstCall[2] as AuthOpts;
      expect(opts.token).toBeUndefined();
      expect(opts.oidcToken).toBeUndefined();
      expect(opts.storeId).toBe("abc123store");
    });

    test("delete/copy/list/head also pass OIDC credentials", async () => {
      // Spot-check the rest of the surface — every call site spreads the
      // same auth object, so one mis-wiring would show up in any of them.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });
      await files.delete("a.txt");
      await files.copy("a.txt", "b.txt");
      await files.list();
      await files.head("a.txt");
      assertOidc(delMock.mock.calls.at(-1)?.[1] as AuthOpts | undefined);
      assertOidc(copyMock.mock.calls.at(-1)?.[2] as AuthOpts | undefined);
      assertOidc(listMock.mock.calls.at(-1)?.[0] as AuthOpts | undefined);
      assertOidc(headMock.mock.calls.at(-1)?.[1] as AuthOpts | undefined);
    });

    test("private-mode download uses OIDC credentials, not a token", async () => {
      // The private path goes through `blob.get(...)` separately from the
      // other SDK calls, so it gets its own regression guard.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob({ access: "private" }) });
      await files.download("a.txt");
      const [firstGet] = getMock.mock.calls;

      if (!firstGet) {
        throw new Error("expected get to have been called");
      }

      const [, getOpts] = firstGet;
      const o = getOpts as AuthOpts & { access: string };
      expect(o.access).toBe("private");
      expect(o.token).toBeUndefined();
      expect(o.oidcToken).toBeUndefined();
      expect(o.storeId).toBe("abc123store");
    });

    test("url fast path uses BLOB_STORE_ID env when no RW token exists (OIDC setup)", async () => {
      // OIDC users have no RW token to derive a storeId from, so the URL
      // fast path has to fall back to `BLOB_STORE_ID`. Otherwise public
      // URL lookups would round-trip to head() on every call.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "abc123store";
      const files = new Files({ adapter: vercelBlob() });
      headMock.mockClear();
      const url = await files.url("a.txt");
      expect(url).toBe(
        "https://abc123store.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url fast path prefers BLOB_STORE_ID over the RW token's embedded storeId", async () => {
      // `BLOB_STORE_ID` is the explicit override for any auth scheme — it
      // must win over (and not require) a derivable RW token, matching the
      // pre-existing precedence.
      process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_tokenstore1_random";
      process.env.BLOB_STORE_ID = "envstore123";
      const files = new Files({ adapter: vercelBlob() });
      headMock.mockClear();
      const url = await files.url("a.txt");
      expect(url).toBe(
        "https://envstore123.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url follows an explicit token's store over BLOB_STORE_ID", async () => {
      // Every other call authenticates with the token, so the link must name
      // the token's store, not the one the env connects the project to.
      process.env.BLOB_STORE_ID = "envstore123";
      const token = "vercel_blob_rw_tokenstore1_random";
      headMock.mockClear();
      const fromToken = new Files({ adapter: vercelBlob({ token }) });
      expect(await fromToken.url("a.txt")).toBe(
        "https://tokenstore1.public.blob.vercel-storage.com/a.txt"
      );

      const explicit = new Files({
        adapter: vercelBlob({ storeId: "optstore123", token }),
      });

      expect(await explicit.url("a.txt")).toBe(
        "https://optstore123.public.blob.vercel-storage.com/a.txt"
      );

      // A token that names no store still falls back to the env.
      const opaque = new Files({ adapter: vercelBlob({ token: "opaque" }) });
      expect(await opaque.url("a.txt")).toBe(
        "https://envstore123.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url re-resolves a rotated BLOB_STORE_ID", async () => {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "initialstore";
      const files = new Files({ adapter: vercelBlob() });

      process.env.BLOB_STORE_ID = "rotatedstore";
      headMock.mockClear();
      const url = await files.url("a.txt");

      expect(url).toBe(
        "https://rotatedstore.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url keeps an explicitly configured storeId fixed", async () => {
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "environment-oidc";
      process.env.BLOB_STORE_ID = "environmentstore";

      const files = new Files({
        adapter: vercelBlob({
          oidcToken: "explicit-oidc",
          storeId: "explicitstore",
        }),
      });

      process.env.VERCEL_OIDC_TOKEN = "rotated-environment-oidc";
      process.env.BLOB_STORE_ID = "rotatedstore";
      headMock.mockClear();
      const url = await files.url("a.txt");

      expect(url).toBe(
        "https://explicitstore.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("url fast path strips the `store_` prefix from BLOB_STORE_ID", async () => {
      // Docs: "The SDK accepts the value in either `store_<id>` or `<id>`
      // form." The CDN host uses the bare id, so a `store_`-prefixed env
      // value must produce the same URL as the unprefixed form.
      delete process.env.BLOB_READ_WRITE_TOKEN;
      process.env.VERCEL_OIDC_TOKEN = "oidc-token";
      process.env.BLOB_STORE_ID = "store_abc123store";
      const files = new Files({ adapter: vercelBlob() });
      headMock.mockClear();
      const url = await files.url("a.txt");
      expect(url).toBe(
        "https://abc123store.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });

    test("explicit storeId option powers the fast path even with a token-style URL miss", async () => {
      // Mixing a custom `token` shape (no derivable id) with an explicit
      // `storeId` should still produce a fast-path URL — covers the
      // user-supplies-everything case.
      process.env.BLOB_READ_WRITE_TOKEN = "custom_token_shape_x";

      const files = new Files({
        adapter: vercelBlob({ storeId: "abc123store" }),
      });

      headMock.mockClear();
      const url = await files.url("a.txt");
      expect(url).toBe(
        "https://abc123store.public.blob.vercel-storage.com/a.txt"
      );
      expect(headMock).not.toHaveBeenCalled();
    });
  });
});

// The real `presignUrl()` signs locally (an HMAC, no request), so it can show
// what the private `url()` guard is for: which keys its GET URL still names.
// If a later `@vercel/blob` starts encoding the pathname, the `false` rows
// here fail, and the guard (with its rows above) can go.
describe("vercel-blob presigned GET URLs through @vercel/blob", () => {
  test.each(PRESIGNED_GET_KEYS)(
    "the SDK's URL for %j names that key: %p",
    async (key, named) => {
      const validUntil = Date.now() + 60_000;

      const scope = {
        operations: ["get"],
        pathname: key,
        storeId: "abc123store",
        validUntil,
      };

      // ASCII-only JSON (`\uXXXX` escapes): the SDK decodes this payload with
      // `atob`, which doesn't read UTF-8.
      const payload = JSON.stringify(scope).replaceAll(
        /[\u0080-\uFFFF]/gu,
        (char) => `\\u${char.codePointAt(0)?.toString(16).padStart(4, "0")}`
      );

      const { presignedUrl } = await realPresignUrl(
        {
          clientSigningToken: "client-signing-token",
          delegationToken: `${Buffer.from(payload).toString("base64url")}.signature`,
        },
        { access: "private", operation: "get", pathname: key, validUntil }
      );

      const url = new URL(presignedUrl);

      // What a server reading this URL would take the pathname to be; a
      // malformed escape has no reading at all.
      const requested = ((): string | undefined => {
        try {
          return decodeURIComponent(url.pathname);
        } catch {
          return undefined;
        }
      })();

      expect(
        url.host === "abc123store.private.blob.vercel-storage.com" &&
          requested === `/${key}`
      ).toBe(named);
    }
  );
});

// A key as it appears in a blob URL: each path segment percent-encoded.
const encodedPath = (key: string): string =>
  key.split("/").map(encodeURIComponent).join("/");

// These cases run the real `@vercel/blob` `get()` against a loopback stand-in
// for a private store, so what's asserted is the URL the SDK really requests.
// Given a pathname, `get()` builds `https://<store>.private…/<pathname>` by
// plain concatenation: a `#` starts a fragment and a `?` a query, so the read
// went to whatever blob sits at the truncated path (the decoys below). The
// adapter hands it the blob's own URL from `head()` instead. The stand-in's
// origin counts as a blob URL because `VERCEL_BLOB_API_URL` points at it.
describe("vercel-blob private download through @vercel/blob", () => {
  const objects = new Map<string, string>();
  const requests: { authorization: string | null; url: string }[] = [];

  const serveStore = () =>
    Bun.serve({
      fetch(request) {
        const url = new URL(request.url);
        requests.push({
          authorization: request.headers.get("authorization"),
          url: `${url.pathname}${url.search}`,
        });

        const body = objects.get(
          url.pathname.slice(1).split("/").map(decodeURIComponent).join("/")
        );

        return body === undefined
          ? new Response(null, { status: 404 })
          : new Response(body, { headers: { "content-type": "text/plain" } });
      },
      hostname: "127.0.0.1",
      port: 0,
    });

  let store: ReturnType<typeof serveStore> | undefined;

  // One private download with head() answering as the store does (the blob's
  // percent-encoded URL) and `blob.get` delegating to the real SDK.
  const downloadThroughSdk = (key: string, downloadOpts?: { as: "stream" }) => {
    headMock.mockImplementationOnce((pathname) =>
      Promise.resolve({
        cacheControl: "",
        contentDisposition: "",
        contentType: "text/plain",
        downloadUrl: "",
        etag: '"etag"',
        pathname,
        size: 5,
        uploadedAt: new Date(),
        url: `http://127.0.0.1:${store?.port}/${encodedPath(pathname)}`,
      })
    );
    getMock.mockImplementationOnce(
      (urlOrPathname, opts) =>
        realGet(
          urlOrPathname,
          opts as Parameters<typeof realGet>[1]
        ) as Promise<GetMockResult>
    );
    const files = new Files({ adapter: vercelBlob({ access: "private" }) });

    return files.download(key, downloadOpts);
  };

  beforeAll(() => {
    store = serveStore();
    process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${store.port}/api/blob`;
  });

  afterAll(async () => {
    delete process.env.VERCEL_BLOB_API_URL;
    await store?.stop(true);
  });

  beforeEach(() => {
    requests.length = 0;
    objects.clear();
    // Where an unencoded `#` or `?` would cut each key below short.
    objects.set("reports/Invoice ", "decoy");
    objects.set("q", "decoy");
  });

  test.each([
    "reports/Invoice #42.pdf",
    "q?x=1.txt",
    "100%.txt",
    "my file.txt",
    "日本語/ファイル.txt",
    "plain/a.txt",
  ])("%s is read from its own URL", async (key) => {
    objects.set(key, `body of ${key}`);
    const file = await downloadThroughSdk(key);
    expect(await file.text()).toBe(`body of ${key}`);
    expect(file.key).toBe(key);
    expect(requests).toEqual([
      {
        authorization: "Bearer test-token",
        // `cache=0`: read from origin, so the body matches head()'s metadata.
        url: `/${encodedPath(key)}?cache=0`,
      },
    ]);
  });

  test("a streamed download reads the same URL", async () => {
    const key = "reports/Invoice #42.pdf";
    objects.set(key, "streamed body");
    const file = await downloadThroughSdk(key, { as: "stream" });
    expect(await new Response(file.stream()).text()).toBe("streamed body");
    expect(requests.map((request) => request.url)).toEqual([
      "/reports/Invoice%20%2342.pdf?cache=0",
    ]);
  });

  test("a blob that is gone by the time it is read is NotFound, named by its key", async () => {
    await expect(downloadThroughSdk("gone #1.txt")).rejects.toMatchObject({
      code: "NotFound",
      message: "vercel-blob: private blob not found: gone #1.txt",
    });
    expect(requests.map((request) => request.url)).toEqual([
      "/gone%20%231.txt?cache=0",
    ]);
  });
});

// What a Vercel Function installs on `globalThis` for each invocation;
// `@vercel/oidc` reads the request's headers through it.
const REQUEST_CONTEXT = Symbol.for("@vercel/request-context");

const inRequest = (oidcToken: string) => {
  Reflect.set(globalThis, REQUEST_CONTEXT, {
    get: () => ({ headers: { "x-vercel-oidc-token": oidcToken } }),
  });
};

const jwtSegment = (value: Record<string, number | string>): string =>
  Buffer.from(JSON.stringify(value)).toString("base64url");

// `@vercel/oidc` decodes the payload to check `exp` (and would refresh an
// expired or unreadable token), so these are JWT-shaped and unexpired. The
// signature is only verified server-side.
const oidcJwt = (subject: string): string =>
  [
    jwtSegment({ alg: "RS256", typ: "JWT" }),
    jwtSegment({ exp: Math.floor(Date.now() / 1000) + 3600, sub: subject }),
    "signature",
  ].join(".");

// These cases run the real `@vercel/blob` (`head` and `issueSignedToken`,
// captured above) against a loopback stand-in for the Blob API, so its own
// credential lookup runs: the request's `x-vercel-oidc-token` header, then
// `VERCEL_OIDC_TOKEN`, then `BLOB_READ_WRITE_TOKEN`. The SDK sends requests
// through its own `undici` fetch, which the patched `globalThis.fetch` can't
// intercept, hence a real listener. Each case that relies on OIDC supplies
// an unexpired token: with none, `@vercel/oidc` would try to refresh one
// through the Vercel CLI.
describe("vercel-blob OIDC lookup through @vercel/blob", () => {
  interface SeenRequest {
    authorization: string | null;
    path: string;
    storeId: string | null;
  }

  const seen: SeenRequest[] = [];

  const serveBlobApi = () =>
    Bun.serve({
      fetch(request) {
        const url = new URL(request.url);
        seen.push({
          authorization: request.headers.get("authorization"),
          path: url.pathname,
          storeId: request.headers.get("x-vercel-blob-store-id"),
        });

        if (url.pathname.endsWith("/signed-token")) {
          return Response.json({
            clientSigningToken: "client-signing-token",
            delegationToken: "delegation-token",
            validUntil: Date.now() + 60_000,
          });
        }

        const pathname = url.searchParams.get("url") ?? "";

        return Response.json({
          cacheControl: "",
          contentDisposition: "",
          contentType: "text/plain",
          downloadUrl: `https://blob.test/${pathname}?download=1`,
          etag: `"etag-${pathname}"`,
          pathname,
          size: 5,
          uploadedAt: new Date().toISOString(),
          url: `https://blob.test/${pathname}`,
        });
      },
      hostname: "127.0.0.1",
      port: 0,
    });

  let blobApi: ReturnType<typeof serveBlobApi> | undefined;

  // Runs one `files.head()` through the real SDK and returns the credentials
  // the stand-in saw on that request.
  const credentialsOfHead = async (
    files: Files,
    key = "a.txt"
  ): Promise<SeenRequest> => {
    // The adapter passes `BlobCommandOptions`; the mock just types it unknown.
    headMock.mockImplementationOnce((pathname, opts) =>
      realHead(pathname, opts as Parameters<typeof realHead>[1])
    );
    const file = await files.head(key);
    expect(file.key).toBe(key);
    expect(seen).toHaveLength(1);
    const [request] = seen;

    if (!request) {
      throw new Error("expected the Blob API stand-in to see a request");
    }

    return request;
  };

  beforeAll(() => {
    blobApi = serveBlobApi();
    process.env.VERCEL_BLOB_API_URL = `http://127.0.0.1:${blobApi.port}/api/blob`;
    // Fail fast instead of backing off if the stand-in ever errors.
    process.env.VERCEL_BLOB_RETRIES = "0";
  });

  afterAll(async () => {
    delete process.env.VERCEL_BLOB_API_URL;
    delete process.env.VERCEL_BLOB_RETRIES;
    await blobApi?.stop(true);
  });

  beforeEach(() => {
    seen.length = 0;
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, REQUEST_CONTEXT);
  });

  test("a module-scope adapter with only BLOB_STORE_ID uses the request's header token", async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_STORE_ID = "store_abc123store";
    // Constructed outside any request, like a module-scope `lib/files.ts`.
    const files = new Files({ adapter: vercelBlob() });

    const token = oidcJwt("request");
    inRequest(token);
    expect(await credentialsOfHead(files)).toEqual({
      authorization: `Bearer ${token}`,
      path: "/api/blob",
      storeId: "abc123store",
    });
  });

  test("the request's OIDC token wins over BLOB_READ_WRITE_TOKEN", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_secret";
    process.env.BLOB_STORE_ID = "abc123store";
    const files = new Files({ adapter: vercelBlob() });

    const token = oidcJwt("request");
    inRequest(token);
    const { authorization } = await credentialsOfHead(files);
    expect(authorization).toBe(`Bearer ${token}`);
  });

  test("the request's OIDC token wins over a stale VERCEL_OIDC_TOKEN", async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_STORE_ID = "abc123store";
    process.env.VERCEL_OIDC_TOKEN = oidcJwt("build");
    const files = new Files({ adapter: vercelBlob() });

    const token = oidcJwt("request");
    inRequest(token);
    const { authorization } = await credentialsOfHead(files);
    expect(authorization).toBe(`Bearer ${token}`);
  });

  test("outside a request, VERCEL_OIDC_TOKEN is used, ahead of BLOB_READ_WRITE_TOKEN", async () => {
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_secret";
    process.env.BLOB_STORE_ID = "abc123store";
    const token = oidcJwt("development");
    process.env.VERCEL_OIDC_TOKEN = token;
    const files = new Files({ adapter: vercelBlob() });

    expect(await credentialsOfHead(files)).toEqual({
      authorization: `Bearer ${token}`,
      path: "/api/blob",
      storeId: "abc123store",
    });
  });

  test("an explicit token option still beats the request's OIDC token", async () => {
    process.env.BLOB_STORE_ID = "abc123store";

    const files = new Files({
      adapter: vercelBlob({ token: "vercel_blob_rw_tokenstore1_explicit" }),
    });

    inRequest(oidcJwt("request"));
    expect(await credentialsOfHead(files)).toEqual({
      authorization: "Bearer vercel_blob_rw_tokenstore1_explicit",
      path: "/api/blob",
      storeId: "tokenstore1",
    });
  });

  test("without a store id, BLOB_READ_WRITE_TOKEN is used even inside a request", async () => {
    // OIDC needs a store id; `@vercel/blob` skips a token it can't pair with
    // one and falls back to the read-write token, and so does the adapter.
    process.env.BLOB_READ_WRITE_TOKEN = "vercel_blob_rw_abc123store_secret";
    const files = new Files({ adapter: vercelBlob() });

    inRequest(oidcJwt("request"));
    expect(await credentialsOfHead(files)).toEqual({
      authorization: "Bearer vercel_blob_rw_abc123store_secret",
      path: "/api/blob",
      storeId: "abc123store",
    });
  });

  test("private url() and signedUploadUrl() issue signed tokens with the request's OIDC token", async () => {
    delete process.env.BLOB_READ_WRITE_TOKEN;
    process.env.BLOB_STORE_ID = "abc123store";
    const files = new Files({ adapter: vercelBlob({ access: "private" }) });

    const token = oidcJwt("request");
    inRequest(token);
    issueSignedTokenMock
      .mockImplementationOnce(realIssueSignedToken)
      .mockImplementationOnce(realIssueSignedToken);
    expect(await files.url("a.txt")).toBe(
      "https://presigned.example.com/private/get/a.txt?sig=abc"
    );
    await files.signedUploadUrl("b.txt", { expiresIn: 60 });

    const signedTokenRequest = {
      authorization: `Bearer ${token}`,
      path: "/api/blob/signed-token",
      storeId: "abc123store",
    };

    expect(seen).toEqual([signedTokenRequest, signedTokenRequest]);
  });
});

describe("vercel-blob resumable uploads", () => {
  const FIVE_MIB = 5 * 1024 * 1024;

  test("fresh multipart upload creates, uploads parts, and completes", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const control = new UploadControl();

    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      {
        control,
        multipart: { partSize: FIVE_MIB },
      }
    );

    expect(result.etag).toBe("mpu-final");
    expect(result.size).toBe(FIVE_MIB + 10);
    expect(control.status).toBe("completed");
    expect(createMultipartUploadMock).toHaveBeenCalledTimes(1);
    expect(uploadPartMock).toHaveBeenCalledTimes(2);
    expect(completeMultipartUploadMock).toHaveBeenCalledTimes(1);
    // The session token carries the completed parts (no server list-parts).
    const { session } = control;
    expect(session?.provider).toBe("vercel-blob");

    if (session?.provider === "vercel-blob") {
      expect(session.parts).toHaveLength(2);
    }
  });

  test("create and complete carry allowOverwrite and cacheControl like upload()", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
      cacheControl: "public, max-age=120",
      control: new UploadControl(),
      multipart: { partSize: FIVE_MIB },
    });
    const [, createOpts] = createMultipartUploadMock.mock.calls[0] ?? [];
    const completeOpts = completeMultipartUploadMock.mock.calls[0]?.[2];

    for (const opts of [createOpts, completeOpts]) {
      expect(opts).toMatchObject({
        allowOverwrite: true,
        cacheControlMaxAge: 120,
      });
    }
  });

  test("allowOverwrite: false reaches the multipart requests", async () => {
    const files = new Files({
      adapter: vercelBlob({ allowOverwrite: false }),
    });

    await files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
      control: new UploadControl(),
      multipart: { partSize: FIVE_MIB },
    });
    const [, createOpts] = createMultipartUploadMock.mock.calls[0] ?? [];
    const completeOpts = completeMultipartUploadMock.mock.calls[0]?.[2];
    expect(createOpts).toMatchObject({ allowOverwrite: false });
    expect(completeOpts).toMatchObject({ allowOverwrite: false });
    expect(createOpts).not.toHaveProperty("cacheControlMaxAge");
  });

  test("a resumable cacheControl without max-age throws before any provider call", async () => {
    const files = new Files({ adapter: vercelBlob() });
    await expect(
      files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
        cacheControl: "no-cache",
        control: new UploadControl(),
      })
    ).rejects.toMatchObject({ code: "Unsupported", permanent: true });
    expect(createMultipartUploadMock).not.toHaveBeenCalled();
  });

  test("resume re-attaches the token's parts and uploads only the rest", async () => {
    const files = new Files({ adapter: vercelBlob() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      key: "big.bin",
      partSize: FIVE_MIB,
      parts: [{ etag: "etag-1", partNumber: 1, size: FIVE_MIB }],
      provider: "vercel-blob",
      storageKey: "big.bin",
      uploadId: "mpu-1",
    };

    const result = await files.upload(
      "big.bin",
      new Uint8Array(FIVE_MIB + 10),
      { control: UploadControl.from(token), multipart: { partSize: FIVE_MIB } }
    );

    expect(result.size).toBe(FIVE_MIB + 10);
    expect(createMultipartUploadMock).not.toHaveBeenCalled();
    // Part 1 was already in the token → only part 2 is uploaded.
    expect(uploadPartMock).toHaveBeenCalledTimes(1);
  });

  test("resume slices on the token's pinned partSize, not the call's", async () => {
    // The token was minted with 6 MiB parts; the resuming call passes no
    // `multipart`, whose default is 5 MiB. Slicing at 5 MiB would misalign
    // with the token's 6 MiB part 1 and commit overlapping bytes.
    const SIX_MIB = 6 * 1024 * 1024;
    const files = new Files({ adapter: vercelBlob() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      key: "big.bin",
      partSize: SIX_MIB,
      parts: [{ etag: "etag-1", partNumber: 1, size: SIX_MIB }],
      provider: "vercel-blob",
      storageKey: "big.bin",
      uploadId: "mpu-1",
    };

    const result = await files.upload("big.bin", new Uint8Array(SIX_MIB * 2), {
      control: UploadControl.from(token),
    });

    expect(result.size).toBe(SIX_MIB * 2);
    // Only part 2 is uploaded, as the second 6 MiB slice.
    expect(uploadPartMock).toHaveBeenCalledTimes(1);
    const [, data, partOpts] = uploadPartMock.mock.calls[0] ?? [];
    expect((data as Uint8Array).byteLength).toBe(SIX_MIB);
    expect(partOpts).toMatchObject({ partNumber: 2 });
    const [, parts] = completeMultipartUploadMock.mock.calls[0] ?? [];
    expect(parts).toEqual([
      { etag: "etag-1", partNumber: 1 },
      { etag: expect.any(String), partNumber: 2 },
    ]);
  });

  test("a createMultipartUpload failure is wrapped", async () => {
    createMultipartUploadMock.mockImplementationOnce(() =>
      Promise.reject(new Error("mpu boom"))
    );
    const files = new Files({ adapter: vercelBlob() });
    await expect(
      files.upload("big.bin", "data", { control: new UploadControl() })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("an uploadPart failure rejects when retries are exhausted", async () => {
    uploadPartMock.mockImplementationOnce(() =>
      Promise.reject(new Error("part boom"))
    );
    const files = new Files({ adapter: vercelBlob() });
    await expect(
      files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
        control: new UploadControl(),
        multipart: { concurrency: 1, partSize: FIVE_MIB },
        retries: 0,
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("abort stops the upload (discard is a no-op)", async () => {
    const files = new Files({ adapter: vercelBlob() });
    const control = new UploadControl();
    let aborting: Promise<void> | undefined;

    const promise = files.upload("ab.bin", new Uint8Array(FIVE_MIB + 10), {
      control,
      multipart: { concurrency: 1, partSize: FIVE_MIB },
      onProgress: ({ loaded }) => {
        if (loaded >= FIVE_MIB && !aborting) {
          aborting = control.abort();
        }
      },
    });

    await expect(promise).rejects.toMatchObject({ aborted: true });
    await aborting;
    expect(control.status).toBe("aborted");
  });

  test("a completeMultipartUpload failure is wrapped", async () => {
    completeMultipartUploadMock.mockImplementationOnce(() =>
      Promise.reject(new Error("complete boom"))
    );
    const files = new Files({ adapter: vercelBlob() });
    await expect(
      files.upload("big.bin", new Uint8Array(FIVE_MIB + 10), {
        control: new UploadControl(),
        multipart: { partSize: FIVE_MIB },
      })
    ).rejects.toBeInstanceOf(FilesError);
  });

  test("driver calls before begin/adopt fail as Invalid", () => {
    const driver = vercelBlob().resumableUpload?.("big.bin", {});

    if (driver?.mode !== "parts") {
      throw new Error("expected a parts driver");
    }

    expect(() => driver.probe()).toThrow(
      expect.objectContaining({
        code: "Invalid",
        message: "vercel-blob: resumable upload not started.",
      })
    );
  });

  test("complete falls back to octet-stream when neither the token nor the blob names a type", async () => {
    completeMultipartUploadMock.mockImplementationOnce((pathname: string) =>
      Promise.resolve({
        etag: "mpu-final",
        pathname,
        url: `https://blob.example.com/${pathname}`,
      } as unknown as Awaited<ReturnType<typeof completeMultipartUploadMock>>)
    );
    const driver = vercelBlob().resumableUpload?.("big.bin", {});

    if (driver?.mode !== "parts") {
      throw new Error("expected a parts driver");
    }

    // A hand-built (or older) token without a content type.
    driver.adopt({
      key: "big.bin",
      partSize: FIVE_MIB,
      parts: [],
      provider: "vercel-blob",
      storageKey: "big.bin",
      uploadId: "mpu-1",
    } as unknown as ResumableUploadSession);

    const result = await driver.complete([
      { etag: "etag-1", partNumber: 1, size: 3 },
    ]);

    expect(result.contentType).toBe("application/octet-stream");
    expect(result.size).toBe(3);
  });

  test("resuming a token for a different key throws", async () => {
    const files = new Files({ adapter: vercelBlob() });

    const token: ResumableUploadSession = {
      contentType: "application/octet-stream",
      key: "other.bin",
      partSize: FIVE_MIB,
      parts: [],
      provider: "vercel-blob",
      storageKey: "other.bin",
      uploadId: "mpu-1",
    };

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toMatchObject({
      code: "Invalid",
      message: expect.stringMatching(/does not match/u),
    });
  });

  test("resuming a non-vercel-blob token throws", async () => {
    const files = new Files({ adapter: vercelBlob() });

    const token = {
      bucket: "b",
      key: "big.bin",
      provider: "gcs",
      uri: "u",
    } as ResumableUploadSession;

    await expect(
      files.upload("big.bin", "data", { control: UploadControl.from(token) })
    ).rejects.toThrow(/Cannot resume a gcs/u);
  });
});
