import { describe, expect, test } from "bun:test";

import { failover } from "../src/failover/index.js";
import { Files } from "../src/index.js";
import type {
  Adapter,
  ListResult,
  SignedUpload,
  SignUploadOptions,
  StoredFile,
  UrlOptions,
} from "../src/index.js";
import { signedUrlPolicy } from "../src/signed-url-policy/index.js";
import type { SignedUrlPolicyOptions } from "../src/signed-url-policy/index.js";
import { tiering } from "../src/tiering/index.js";

// A recording adapter: the only methods under test are `url` and
// `signedUploadUrl`, so it captures the exact options the plugin forwards to
// each and returns them for assertion. Every other method is an inert stub the
// plugin never touches.
interface Recorder {
  adapter: Adapter;
  urlOpts: UrlOptions | undefined;
  signOpts: SignUploadOptions | undefined;
}

const recorder = (): Recorder => {
  const rec: Recorder = {
    adapter: undefined as unknown as Adapter,
    signOpts: undefined,
    urlOpts: undefined,
  };

  rec.adapter = {
    // It signs (and binds a disposition), like the S3 family.
    capabilities: { signedUrl: { disposition: true, supported: true } },
    copy: () => Promise.resolve(),
    delete: () => Promise.resolve(),
    download: () => Promise.resolve({} as StoredFile),
    exists: () => Promise.resolve(true),
    head: () => Promise.resolve({} as StoredFile),
    list: () => Promise.resolve({ items: [] } as ListResult),
    name: "recorder",
    raw: {},
    signedUploadUrl: (key, opts): Promise<SignedUpload> => {
      rec.signOpts = opts;

      return Promise.resolve({ method: "PUT", url: `rec://${key}` });
    },
    upload: (key) =>
      Promise.resolve({
        contentType: "application/octet-stream",
        etag: "e",
        key,
        lastModified: 0,
        size: 0,
      }),
    url: (key, opts): Promise<string> => {
      rec.urlOpts = opts;

      return Promise.resolve(`rec://${key}`);
    },
  };

  return rec;
};

const withPolicy = (
  options: SignedUrlPolicyOptions = {},
  rec: Recorder = recorder()
): { files: Files; rec: Recorder } => ({
  files: new Files({
    adapter: rec.adapter,
    plugins: [signedUrlPolicy(options)],
  }),
  rec,
});

describe("signedUrlPolicy — url() disposition", () => {
  test("forces attachment by default when the caller passes none", async () => {
    const { files, rec } = withPolicy();
    await files.url("user.html");
    expect(rec.urlOpts?.responseContentDisposition).toBe("attachment");
  });

  test("overrides an inline disposition", async () => {
    const { files, rec } = withPolicy();
    await files.url("user.html", { responseContentDisposition: "inline" });
    expect(rec.urlOpts?.responseContentDisposition).toBe("attachment");
  });

  test("preserves a caller-set attachment with a filename", async () => {
    const { files, rec } = withPolicy();
    await files.url("doc.pdf", {
      responseContentDisposition: 'attachment; filename="report.pdf"',
    });
    expect(rec.urlOpts?.responseContentDisposition).toBe(
      'attachment; filename="report.pdf"'
    );
  });

  test("treats a leading-whitespace attachment as already safe", async () => {
    const { files, rec } = withPolicy();
    await files.url("doc.pdf", {
      responseContentDisposition: "  attachment",
    });
    expect(rec.urlOpts?.responseContentDisposition).toBe("  attachment");
  });

  test("overrides an attachment carrying control characters", async () => {
    const { files, rec } = withPolicy();
    await files.url("doc.pdf", {
      responseContentDisposition: "attachment\r\nx-injected: 1",
    });
    expect(rec.urlOpts?.responseContentDisposition).toBe("attachment");
    await files.url("doc.pdf", {
      responseContentDisposition: "attachment;\tfilename=a.pdf",
    });
    expect(rec.urlOpts?.responseContentDisposition).toBe(
      "attachment;\tfilename=a.pdf"
    );
    await files.url("doc.pdf", {
      responseContentDisposition: "attachment\u007F",
    });
    expect(rec.urlOpts?.responseContentDisposition).toBe("attachment");
  });

  test("uses a configured default disposition with a filename", async () => {
    const { files, rec } = withPolicy({
      disposition: 'attachment; filename="download.bin"',
    });

    await files.url("blob");
    expect(rec.urlOpts?.responseContentDisposition).toBe(
      'attachment; filename="download.bin"'
    );
  });

  test("disposition:false leaves the caller's disposition untouched", async () => {
    const { files, rec } = withPolicy({ disposition: false });
    await files.url("user.html", { responseContentDisposition: "inline" });
    expect(rec.urlOpts?.responseContentDisposition).toBe("inline");
  });

  test("disposition:false leaves an absent disposition absent", async () => {
    const { files, rec } = withPolicy({ disposition: false });
    await files.url("user.html");
    expect(rec.urlOpts?.responseContentDisposition).toBeUndefined();
  });
});

describe("signedUrlPolicy — url() expiry", () => {
  test("clamps an over-cap expiresIn down to the cap", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.url("a", { expiresIn: 86_400 });
    expect(rec.urlOpts?.expiresIn).toBe(900);
  });

  test("leaves an under-cap expiresIn as-is", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.url("a", { expiresIn: 60 });
    expect(rec.urlOpts?.expiresIn).toBe(60);
  });

  test("pins an absent expiresIn to the cap to guarantee the ceiling", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.url("a");
    expect(rec.urlOpts?.expiresIn).toBe(900);
  });

  // A URL can't be signed for any of these, so `url()` would always throw.
  test.each([Number.NaN, -1, 0, 90.5])(
    "refuses a maxExpiresIn of %p",
    (maxExpiresIn) => {
      expect(() => signedUrlPolicy({ maxExpiresIn })).toThrow(
        /maxExpiresIn must be a positive integer number of seconds/u
      );
    }
  );

  test("treats a maxExpiresIn of Infinity as no cap", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: Infinity });
    await files.url("a");
    expect(rec.urlOpts?.expiresIn).toBeUndefined();
    await files.url("a", { expiresIn: 86_400 });
    expect(rec.urlOpts?.expiresIn).toBe(86_400);
    await files.signedUploadUrl("a", { expiresIn: 86_400 });
    expect(rec.signOpts?.expiresIn).toBe(86_400);
  });

  test("doesn't pin an expiresIn on an instance that only returns permanent links", async () => {
    const rec = recorder();
    rec.adapter = {
      ...rec.adapter,
      capabilities: { publicUrl: true },
    };

    const { files } = withPolicy(
      { disposition: false, maxExpiresIn: 900 },
      rec
    );

    await files.url("a");
    expect(rec.urlOpts?.expiresIn).toBeUndefined();
    // An explicit one still can't be honored there, so the core refuses it.
    await expect(files.url("a", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
    });
  });

  test("leaves expiresIn untouched when no cap is set", async () => {
    const { files, rec } = withPolicy();
    await files.url("a", { expiresIn: 86_400 });
    expect(rec.urlOpts?.expiresIn).toBe(86_400);
  });
});

describe("signedUrlPolicy — signedUploadUrl()", () => {
  test("clamps an over-cap expiresIn", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.signedUploadUrl("a", { expiresIn: 86_400 });
    expect(rec.signOpts?.expiresIn).toBe(900);
  });

  test("leaves an under-cap expiresIn as-is", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.signedUploadUrl("a", { expiresIn: 120 });
    expect(rec.signOpts?.expiresIn).toBe(120);
  });

  test("pins an absent signed-upload expiresIn to the cap", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await (
      files.signedUploadUrl as (
        key: string,
        opts: Partial<SignUploadOptions>
      ) => Promise<SignedUpload>
    )("a", {});
    expect(rec.signOpts?.expiresIn).toBe(900);
  });

  test("injects maxSize when the caller omits it", async () => {
    const { files, rec } = withPolicy({ maxUploadSize: 1024 });
    await files.signedUploadUrl("a", { expiresIn: 60 });
    expect(rec.signOpts?.maxSize).toBe(1024);
  });

  test("clamps an over-cap maxSize down to the cap", async () => {
    const { files, rec } = withPolicy({ maxUploadSize: 1024 });
    await files.signedUploadUrl("a", { expiresIn: 60, maxSize: 9999 });
    expect(rec.signOpts?.maxSize).toBe(1024);
  });

  test("leaves an under-cap maxSize as-is", async () => {
    const { files, rec } = withPolicy({ maxUploadSize: 1024 });
    await files.signedUploadUrl("a", { expiresIn: 60, maxSize: 256 });
    expect(rec.signOpts?.maxSize).toBe(256);
  });

  test("leaves maxSize unset when no upload cap is configured", async () => {
    const { files, rec } = withPolicy({ maxExpiresIn: 900 });
    await files.signedUploadUrl("a", { expiresIn: 60 });
    expect(rec.signOpts?.maxSize).toBeUndefined();
  });

  test.each([{ maxUploadSize: Number.NaN }, { maxUploadSize: -1 }])(
    "refuses %p",
    (options) => {
      expect(() => signedUrlPolicy(options)).toThrow(
        /must be a non-negative number/u
      );
    }
  );

  test.each([Number.NaN, -1])("refuses a maxSize of %p", async (maxSize) => {
    const { files, rec } = withPolicy({ maxUploadSize: 1024 });

    await expect(
      files.signedUploadUrl("a", { expiresIn: 60, maxSize })
    ).rejects.toMatchObject({ code: "Invalid" });

    expect(rec.signOpts).toBeUndefined();
  });

  test("clamps a maxSize of Infinity down to the cap", async () => {
    const { files, rec } = withPolicy({ maxUploadSize: 1024 });
    await files.signedUploadUrl("a", { expiresIn: 60, maxSize: Infinity });
    expect(rec.signOpts?.maxSize).toBe(1024);
  });

  test("treats a maxUploadSize of Infinity as no cap", async () => {
    const { files, rec } = withPolicy({ maxUploadSize: Infinity });
    await files.signedUploadUrl("a", { expiresIn: 60 });
    expect(rec.signOpts?.maxSize).toBeUndefined();
    await files.signedUploadUrl("a", { expiresIn: 60, maxSize: 256 });
    expect(rec.signOpts?.maxSize).toBe(256);
  });

  test("does not force a disposition on signed uploads", async () => {
    const { files, rec } = withPolicy();
    await files.signedUploadUrl("a", { expiresIn: 60 });
    // SignUploadOptions has no disposition field; just confirm it passed through.
    expect(rec.signOpts?.expiresIn).toBe(60);
  });
});

/** A recorder whose adapter declares `capabilities` instead of the default. */
const declaring = (
  capabilities: NonNullable<Adapter["capabilities"]>
): Recorder => {
  const rec = recorder();
  rec.adapter = { ...rec.adapter, capabilities };

  return rec;
};

/** A capped instance over a hot tier and a cold one that holds `cold/`. */
const tiered = (
  hot: NonNullable<Adapter["capabilities"]>,
  cold: NonNullable<Adapter["capabilities"]>
) => {
  const hotTier = declaring(hot);
  const coldTier = declaring(cold);

  const files = new Files({
    adapter: hotTier.adapter,
    plugins: [
      signedUrlPolicy({ disposition: false, maxExpiresIn: 900 }),
      tiering({
        cold: coldTier.adapter,
        route: ({ key }) => (key.startsWith("cold/") ? "cold" : "hot"),
      }),
    ],
  });

  return { coldTier, files, hotTier };
};

describe("signedUrlPolicy — when only some backends sign", () => {
  const signs = { publicUrl: true, signedUrl: { supported: true } };
  const permanent = { publicUrl: true };

  test("caps url() on the hot tier when the cold tier can't sign", async () => {
    const { coldTier, files, hotTier } = tiered(signs, permanent);
    await files.url("a");
    expect(hotTier.urlOpts?.expiresIn).toBe(900);
    // The cold tier's link would never expire, so there is none.
    await expect(files.url("cold/a")).rejects.toMatchObject({
      code: "Unsupported",
    });
    expect(coldTier.urlOpts).toBeUndefined();
    expect(files.capabilities.publicUrl).toBe(false);
  });

  test("caps url() on the cold tier when the hot tier can't sign", async () => {
    const { coldTier, files } = tiered(permanent, signs);
    await files.url("cold/a");
    expect(coldTier.urlOpts?.expiresIn).toBe(900);
    expect(files.capabilities.publicUrl).toBe(false);
  });

  test("returns permanent links when neither tier can sign", async () => {
    const { files, hotTier } = tiered(permanent, permanent);
    await files.url("a");
    expect(hotTier.urlOpts?.expiresIn).toBeUndefined();
    expect(files.capabilities.publicUrl).toBe(true);
  });

  test("decides for each instance when one plugin is installed on two", async () => {
    const signing = declaring(signs);
    const plugins = [signedUrlPolicy({ maxExpiresIn: 900 })];
    const files = new Files({ adapter: signing.adapter, plugins });
    const other = new Files({ adapter: declaring(permanent).adapter, plugins });
    expect(other.capabilities.signedUrl.supported).toBe(false);
    await files.url("a");
    expect(signing.urlOpts?.expiresIn).toBe(900);
  });

  test("caps url() on a failover() primary when a secondary can't sign", async () => {
    const primary = declaring(signs);

    const files = new Files({
      adapter: primary.adapter,
      plugins: [
        signedUrlPolicy({ disposition: false, maxExpiresIn: 900 }),
        failover({ secondaries: declaring(permanent).adapter }),
      ],
    });

    await files.url("a");
    expect(primary.urlOpts?.expiresIn).toBe(900);
  });
});

describe("signedUrlPolicy — capabilities", () => {
  test("a forced disposition makes url() sign, so the permanent link is off", () => {
    const rec = declaring({
      publicUrl: true,
      signedUrl: { disposition: true, supported: true },
    });

    const { files } = withPolicy({}, rec);
    expect(new Files({ adapter: rec.adapter }).capabilities.publicUrl).toBe(
      true
    );
    expect(files.capabilities.publicUrl).toBe(false);
    expect(files.capabilities.signedUrl).toEqual({
      contentType: false,
      disposition: true,
      expiry: "exact",
      supported: true,
    });
  });

  test("no url() is advertised where the disposition can't be bound", async () => {
    // Signs, but can't bind a disposition (Vercel Blob private).
    const signer = withPolicy(
      {},
      declaring({ signedUrl: { disposition: false, supported: true } })
    ).files;

    expect(signer.capabilities.signedUrl).toEqual({
      contentType: false,
      disposition: false,
      expiry: "none",
      supported: false,
    });
    await expect(signer.url("a", { expiresIn: 60 })).rejects.toMatchObject({
      code: "Unsupported",
      message:
        'an expiring url() (`expiresIn`) is not supported by the "signed-url-policy" plugin',
    });
    // Permanent links only (Vercel Blob public).
    const permanent = withPolicy({}, declaring({ publicUrl: true })).files;
    expect(permanent.capabilities.publicUrl).toBe(false);
    expect(permanent.capabilities.signedUrl.supported).toBe(false);
  });

  test("an expiry cap turns the permanent link off only where url() signs", () => {
    const signing = withPolicy(
      { disposition: false, maxExpiresIn: 900 },
      declaring({ publicUrl: true, signedUrl: { supported: true } })
    ).files;

    expect(signing.capabilities.publicUrl).toBe(false);

    const permanent = withPolicy(
      { disposition: false, maxExpiresIn: 900 },
      declaring({ publicUrl: true })
    ).files;

    expect(permanent.capabilities.publicUrl).toBe(true);

    const uncapped = withPolicy(
      { disposition: false },
      declaring({ publicUrl: true, signedUrl: { supported: true } })
    ).files;

    expect(uncapped.capabilities.publicUrl).toBe(true);
  });

  test("an upload-size cap turns off direct uploads that can't enforce maxSize", () => {
    const unbounded = declaring({
      signedUpload: { contentType: true, maxSize: false, supported: true },
    });

    expect(
      withPolicy({ maxUploadSize: 1024 }, unbounded).files.capabilities
        .signedUpload
    ).toEqual({ contentType: false, maxSize: false, supported: false });
    expect(
      withPolicy({ maxExpiresIn: 900 }, unbounded).files.capabilities
        .signedUpload.supported
    ).toBe(true);

    const bounded = declaring({
      signedUpload: { maxSize: true, supported: true },
    });

    expect(
      withPolicy({ maxUploadSize: 1024 }, bounded).files.capabilities
        .signedUpload
    ).toEqual({ contentType: false, maxSize: true, supported: true });
  });
});

describe("signedUrlPolicy — pass-through", () => {
  test("does not disturb other verbs", async () => {
    const { files } = withPolicy({ maxExpiresIn: 900, maxUploadSize: 1024 });
    await files.upload("a", "hi");
    expect(await files.exists("a")).toBe(true);
  });

  test("names the plugin for diagnostics", () => {
    expect(signedUrlPolicy().name).toBe("signed-url-policy");
  });
});
