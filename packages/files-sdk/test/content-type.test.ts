import { describe, expect, test } from "bun:test";

import { contentType, detectContentType } from "../src/content-type/index.js";
import type { ContentTypeOptions } from "../src/content-type/index.js";
import { failover } from "../src/failover/index.js";
import { Files, FilesError } from "../src/index.js";
import type { Adapter } from "../src/index.js";
import { validation } from "../src/validation/index.js";
import { fakeAdapter, withCapabilities } from "./fake-adapter.js";

const withContentType = (
  options: ContentTypeOptions = {},
  adapter: Adapter = fakeAdapter()
): Files => new Files({ adapter, plugins: [contentType(options)] });

const bytes = (...values: number[]): Uint8Array<ArrayBuffer> =>
  new Uint8Array(values);

const ascii = (text: string): Uint8Array<ArrayBuffer> =>
  new Uint8Array(new TextEncoder().encode(text));

const PNG = bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0);
const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0);
const GIF = ascii("GIF89a....");
const BMP = bytes(0x42, 0x4d, 0x3a, 0, 0, 0, 0, 0, 0, 0, 0x36, 0, 0, 0);

const WEBP = bytes(
  0x52,
  0x49,
  0x46,
  0x46,
  0x10,
  0,
  0,
  0,
  0x57,
  0x45,
  0x42,
  0x50
);

const TIFF_LE = bytes(0x49, 0x49, 0x2a, 0x00);
const TIFF_BE = bytes(0x4d, 0x4d, 0x00, 0x2a);
const ICO = bytes(0x00, 0x00, 0x01, 0x00);
const PDF = ascii("%PDF-1.7\n...");

const typeOf = async (files: Files, key: string): Promise<string> => {
  const file = await files.head(key);

  return file.contentType;
};

const streamOf = (...chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(chunk);
      }

      controller.close();
    },
  });

describe("detectContentType — binary signatures", () => {
  test.each([
    ["png", PNG, "image/png"],
    ["jpeg", JPEG, "image/jpeg"],
    ["gif", GIF, "image/gif"],
    ["bmp", BMP, "image/bmp"],
    ["webp", WEBP, "image/webp"],
    ["tiff little-endian", TIFF_LE, "image/tiff"],
    ["tiff big-endian", TIFF_BE, "image/tiff"],
    ["ico", ICO, "image/x-icon"],
    ["pdf", PDF, "application/pdf"],
  ])("detects %s", (_name, data, expected) => {
    expect(detectContentType(data)).toBe(expected);
  });

  test("a too-short body matches no signature", () => {
    expect(detectContentType(bytes(0x89, 0x50))).toBeUndefined();
  });
});

describe("detectContentType — text scan", () => {
  test.each([
    ["doctype", "<!DOCTYPE html><html></html>", "text/html"],
    ["html tag", "<html lang='en'>", "text/html"],
    ["script", "<script>alert(1)</script>", "text/html"],
    ["comment", "<!-- a comment -->", "text/html"],
    ["comment then svg", "<!-- made by hand -->\n<svg/>", "image/svg+xml"],
    ["comments then html", "<!-- a --><!--b--> <html>", "text/html"],
    ["unclosed comment", "<!-- never closed <svg/>", "text/html"],
    ["uppercase svg", "<SVG xmlns='...'></SVG>", "image/svg+xml"],
    ["bare svg", "<svg/>", "image/svg+xml"],
    ["xml prolog + svg", "<?xml version='1.0'?><svg></svg>", "image/svg+xml"],
    ["xml prolog only", "<?xml version='1.0'?><root/>", "application/xml"],
    [
      "xml prolog + xhtml root",
      "<?xml version='1.0'?><html xmlns='http://www.w3.org/1999/xhtml'>",
      "application/xhtml+xml",
    ],
    [
      "prefixed svg root",
      "<?xml version='1.0'?><s:svg xmlns:s='http://www.w3.org/2000/svg'>",
      "image/svg+xml",
    ],
    [
      "root in the xhtml namespace",
      '<?xml version="1.0"?><foo xmlns = "http://www.w3.org/1999/xhtml">',
      "application/xhtml+xml",
    ],
    [
      "prefixed root in the svg namespace",
      "<?xml version='1.0'?><a:x xmlns:a='http://www.w3.org/2000/svg'/>",
      "image/svg+xml",
    ],
    [
      "root past a pi, comment, and doctype subset",
      "<?xml version='1.0'?>\n<?style x?><!-- <svg> -->" +
        "<!DOCTYPE html [<!ENTITY a '<b>'>]><html>",
      "application/xhtml+xml",
    ],
    [
      "doctype without a subset",
      "<?xml version='1.0'?><!DOCTYPE svg PUBLIC 'x'><svg>",
      "image/svg+xml",
    ],
    [
      "svg only below a generic root",
      "<?xml version='1.0'?><feed><svg/></feed>",
      "application/xml",
    ],
    [
      "an unrelated namespace prefix",
      "<?xml version='1.0'?><feed xmlns:h='http://www.w3.org/1999/xhtml'>",
      "application/xml",
    ],
    ["unclosed pi", "<?xml version='1.0'", "application/xml"],
    [
      "unclosed comment after a prolog",
      "<?xml version='1.0'?><!-- x",
      "application/xml",
    ],
    ["unclosed doctype", "<?xml version='1.0'?><!DOCTYPE x", "application/xml"],
    [
      "unclosed doctype subset",
      "<?xml version='1.0'?><!DOCTYPE x [<!ENTITY",
      "application/xml",
    ],
    [
      "text where a root should be",
      "<?xml version='1.0'?>hi",
      "application/xml",
    ],
    [
      "a root cut off by the window",
      `<?xml version='1.0'?><svg ${"a".repeat(600)}`,
      "image/svg+xml",
    ],
  ])("detects %s", (_name, text, expected) => {
    expect(detectContentType(ascii(text))).toBe(expected);
  });

  test("skips a leading BOM and whitespace", () => {
    const withBom = bytes(0xef, 0xbb, 0xbf, ...ascii("  \n<svg/>"));
    expect(detectContentType(withBom)).toBe("image/svg+xml");
  });

  test("a tag-like name that isn't a known tag is not html", () => {
    expect(detectContentType(ascii("<svgaroo>"))).toBeUndefined();
  });

  test("plain text matches nothing", () => {
    expect(detectContentType(ascii("just some words"))).toBeUndefined();
  });

  test("an empty body matches nothing", () => {
    expect(detectContentType(new Uint8Array(0))).toBeUndefined();
  });
});

describe("contentType plugin — correct (default)", () => {
  test("rewrites a mislabeled .png that is really HTML", async () => {
    const files = withContentType();
    await files.upload("avatar.png", ascii("<html><body>x</body></html>"), {
      contentType: "image/png",
    });
    expect(await typeOf(files, "avatar.png")).toBe("text/html");
  });

  test("fills in a generic (unset) type from the bytes", async () => {
    const files = withContentType();
    // "blob" has no extension and no contentType, so the SDK default is octet.
    await files.upload("blob", PNG);
    expect(await typeOf(files, "blob")).toBe("image/png");
  });

  test("leaves an honest declared type — and its params — untouched", async () => {
    const files = withContentType();
    await files.upload("page.html", ascii("<html></html>"), {
      contentType: "text/html; charset=utf-8",
    });
    expect(await typeOf(files, "page.html")).toBe("text/html; charset=utf-8");
  });

  test("reads a Blob's own (lying) type when no contentType is given", async () => {
    const files = withContentType();
    await files.upload("b", new Blob([ascii("<svg/>")], { type: "image/png" }));
    expect(await typeOf(files, "b")).toBe("image/svg+xml");
  });
});

describe("contentType plugin — reject", () => {
  test("throws on a genuine mismatch", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("avatar.png", ascii("<html></html>"), {
        contentType: "image/png",
      })
    ).rejects.toThrow(
      /is declared "image\/png" but its bytes are "text\/html"/u
    );
  });

  test("still fills a generic type rather than rejecting it", async () => {
    const files = withContentType({ onMismatch: "reject" });
    // A declared octet-stream is "unset", not a contradiction.
    await files.upload("blob", PNG);
    expect(await typeOf(files, "blob")).toBe("image/png");
  });
});

describe("contentType plugin — unknown bytes", () => {
  test("trusts the declared type by default", async () => {
    const files = withContentType();
    await files.upload("notes.txt", "hello there", {
      contentType: "text/plain; charset=utf-8",
    });
    expect(await typeOf(files, "notes.txt")).toBe("text/plain; charset=utf-8");
  });

  test("rejects when onUnknown is reject", async () => {
    const files = withContentType({ onUnknown: "reject" });
    await expect(files.upload("mystery.bin", bytes(1, 2, 3))).rejects.toThrow(
      /could not identify the contents/u
    );
  });
});

describe("contentType plugin — body shapes", () => {
  test("ArrayBuffer", async () => {
    const files = withContentType();
    await files.upload("file", PDF.buffer);
    expect(await typeOf(files, "file")).toBe("application/pdf");
  });

  test("ArrayBufferView (non-Uint8Array)", async () => {
    const files = withContentType();
    await files.upload("file", new Int8Array(PNG));
    expect(await typeOf(files, "file")).toBe("image/png");
  });

  test("Blob without a type infers from the key, leaving honest matches", async () => {
    const files = withContentType();
    // ".png" + PNG bytes already agree, so nothing is rewritten.
    await files.upload("photo.png", new Blob([PNG]));
    const file = await files.download("photo.png");
    const out = new Uint8Array(await file.arrayBuffer());
    expect(out).toEqual(PNG);
    expect(file.type).toBe("image/png");
  });
});

describe("contentType plugin — the stored type is the checked type", () => {
  test("stores a key-implied type once the bytes confirm it", async () => {
    const files = withContentType();
    // Core never infers from the key, so without forwarding the confirmed
    // type "photo.png" would land as octet-stream while "photo.bin" (a
    // mismatch) lands as image/png.
    await files.upload("photo.png", PNG);
    await files.upload("photo.bin", PNG);
    expect(await typeOf(files, "photo.png")).toBe("image/png");
    expect(await typeOf(files, "photo.bin")).toBe("image/png");
  });

  test("keeps the key-implied params of a confirmed text type", async () => {
    const files = withContentType();
    await files.upload("page.html", "<html></html>");
    expect(await typeOf(files, "page.html")).toBe("text/html; charset=utf-8");
  });

  test("never stores an unconfirmed key-implied type", async () => {
    const files = withContentType();
    // Unrecognized bytes: the ".html" extension alone is no evidence, so the
    // adapter's own default applies, never text/html.
    await files.upload("page.html", "hello <b>there</b>");
    expect(await typeOf(files, "page.html")).toBe("application/octet-stream");
  });
});

describe("contentType plugin — aliases and XML formats", () => {
  test("accepts a real favicon under its registered .ico type", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("favicon.ico", ICO);
    expect(await typeOf(files, "favicon.ico")).toBe("image/vnd.microsoft.icon");
  });

  test.each([
    ["feed.rss", "application/rss+xml", "<rss version='2.0'/>"],
    ["map.kml", "application/vnd.google-earth.kml+xml", "<kml/>"],
    ["track.gpx", "application/gpx+xml", "<gpx/>"],
    ["page.xhtml", "application/xhtml+xml", "<html xmlns='x'/>"],
    ["data.xml", "application/xml", "<root/>"],
  ])("keeps %s (%s) behind an XML prolog", async (key, type, root) => {
    const strict = withContentType({ onMismatch: "reject" });
    await strict.upload(key, `<?xml version="1.0"?>${root}`);
    expect(await typeOf(strict, key)).toBe(type);
  });

  test("accepts an explicit text/xml for a bare XML prolog", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("a", "<?xml version='1.0'?><a/>", {
      contentType: "text/xml",
    });
    expect(await typeOf(files, "a")).toBe("text/xml");
  });

  test("an SVG that opens with a comment stays SVG", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("logo.svg", "<!-- Generator: x -->\n<svg></svg>");
    expect(await typeOf(files, "logo.svg")).toBe("image/svg+xml");
  });

  test("an XML format that opens with a comment keeps its type", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("feed.rss", "<!-- feed --><rss/>");
    await files.upload("map.kml", "<!-- runs past the window");
    expect(await typeOf(files, "feed.rss")).toBe("application/rss+xml");
    expect(await typeOf(files, "map.kml")).toBe(
      "application/vnd.google-earth.kml+xml"
    );
  });

  test("a comment-led body is still HTML for a non-XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("avatar.png", "<!-- x --><b>hi</b>")
    ).rejects.toThrow(
      /is declared "image\/png" but its bytes are "text\/html"/u
    );
  });

  test("HTML after a comment is still HTML under an XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("feed.rss", "<!-- x --><script>alert(1)</script>")
    ).rejects.toThrow(/its bytes are "text\/html"/u);
  });

  test("an XML prolog never satisfies a non-XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("notes.txt", "<?xml version='1.0'?><a/>")
    ).rejects.toThrow(/its bytes are "application\/xml"/u);
  });
});

describe("contentType plugin — streams", () => {
  test("sniffs a short stream that ends within the peek window", async () => {
    const files = withContentType();
    await files.upload("icon", streamOf(ascii("<svg/>")));
    const file = await files.download("icon");
    expect(file.type).toBe("image/svg+xml");
    expect(await file.text()).toBe("<svg/>");
  });

  test("replays the prefix and the remainder of a longer stream", async () => {
    const files = withContentType();
    const head = new Uint8Array(600);
    head.set(PNG, 0);
    const tail = new Uint8Array(100).fill(7);
    await files.upload("big", streamOf(head, tail));
    const file = await files.download("big");
    expect(file.type).toBe("image/png");
    expect(file.size).toBe(700);
  });

  test("cancelling the replayed body cancels the source stream", async () => {
    let sourceCancelled = false;

    const source = new ReadableStream<Uint8Array>({
      cancel() {
        sourceCancelled = true;
      },
      start(controller) {
        // 600 bytes (>= the peek window) leaves the stream open afterwards.
        const chunk = new Uint8Array(600);
        chunk.set(PNG, 0);
        controller.enqueue(chunk);
      },
    });

    const adapter: Adapter = {
      ...fakeAdapter(),
      async upload(key, body) {
        const reader = (body as ReadableStream<Uint8Array>).getReader();
        await reader.read();
        await reader.cancel();

        return { contentType: "image/png", key, size: 0 };
      },
    };

    const files = new Files({ adapter, plugins: [contentType()] });
    await files.upload("img", source);
    expect(sourceCancelled).toBe(true);
  });

  test("a rejected stream upload cancels the source stream", async () => {
    // onMismatch: "reject" throws before next() ever consumes the replay
    // body — the peeked source (a request body, an fd) must be cancelled,
    // not left locked and open.
    let sourceCancelled = false;

    const source = new ReadableStream<Uint8Array>({
      cancel() {
        sourceCancelled = true;
      },
      start(controller) {
        const chunk = new Uint8Array(600);
        chunk.set(ascii("<html><body>hi</body></html>"), 0);
        controller.enqueue(chunk);
      },
    });

    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("avatar.png", source, { contentType: "image/png" })
    ).rejects.toThrow(/declared "image\/png"/u);
    expect(sourceCancelled).toBe(true);
  });

  test("a source whose cancel fails still reports the rejection", async () => {
    const source = new ReadableStream<Uint8Array>({
      cancel() {
        throw new Error("cancel failed");
      },
      start(controller) {
        const chunk = new Uint8Array(600);
        chunk.set(ascii("<html><body>hi</body></html>"), 0);
        controller.enqueue(chunk);
      },
    });

    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("avatar.png", source, { contentType: "image/png" })
    ).rejects.toThrow(/declared "image\/png"/u);
  });
});

describe("contentType plugin — pass-through verbs", () => {
  test("signedUploadUrl fails closed", async () => {
    const files = withContentType();
    await expect(
      files.signedUploadUrl("a.png", { expiresIn: 60 })
    ).rejects.toThrow(/bypasses magic-byte sniffing/u);

    // …and says so up front, so the gateway proxies uploads instead.
    const signing = withCapabilities(fakeAdapter(), {
      signedUpload: { supported: true },
    });

    expect(
      new Files({ adapter: signing, plugins: [contentType()] }).capabilities
        .signedUpload.supported
    ).toBe(false);
  });

  test("download, copy, move, and url pass straight through", async () => {
    const files = withContentType();
    await files.upload("a.png", PNG);
    await files.copy("a.png", "b.png");
    await files.move("b.png", "c.png");
    expect(await files.exists("c.png")).toBe(true);
    expect(await files.url("a.png")).toContain("a.png");
    const file = await files.download("a.png");
    const out = new Uint8Array(await file.arrayBuffer());
    expect(out).toEqual(PNG);
  });
});

describe("contentType plugin — rejections are permanent", () => {
  test("an outer failover() doesn't re-send a rejected write to a plugin-less secondary", async () => {
    const secondary = fakeAdapter();

    const files = new Files({
      adapter: fakeAdapter(),
      plugins: [
        failover({ secondaries: secondary }),
        contentType({ onMismatch: "reject", onUnknown: "reject" }),
      ],
    });

    const rejections = [
      () => files.upload("avatar.png", "<html><body>hi</body></html>"),
      () => files.upload("notes.bin", "plain words"),
      () => files.signedUploadUrl("avatar.png", { expiresIn: 60 }),
    ];

    for (const rejected of rejections) {
      // eslint-disable-next-line no-await-in-loop -- each rejection is inspected on its own
      const failure = await rejected().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(FilesError);
      expect((failure as FilesError).permanent).toBe(true);
      expect((failure as FilesError).message).toMatch(/^contentType: /u);
    }

    expect(secondary.raw.size).toBe(0);
  });
});

describe("contentType plugin — malformed declared types", () => {
  test.each([
    ["a list ending in HTML", "image/png, text/html"],
    ["params then a list", "image/png;a=b, text/html"],
    ["no subtype", "image"],
    ["a control character", "image/png\r\nX-Bad: 1"],
  ])("refuses %s under every mode", async (_name, declared) => {
    for (const options of [
      {},
      { onMismatch: "reject" },
      { onUnknown: "reject" },
    ] satisfies ContentTypeOptions[]) {
      const adapter = fakeAdapter();
      const files = withContentType(options, adapter);

      // A PNG polyglot (matches the claimed image) and unknown bytes (kept as
      // declared under onUnknown: "trust") alike.
      for (const body of [PNG, ascii("<b>hi</b> words")]) {
        // eslint-disable-next-line no-await-in-loop -- each upload is inspected on its own
        const failure = await files
          .upload("x.png", body, { contentType: declared })
          .catch((error: unknown) => error);

        expect(failure).toBeInstanceOf(FilesError);
        expect(failure).toMatchObject({ code: "Invalid", permanent: true });
        expect(String(failure)).toMatch(/malformed content type/u);
      }

      expect(adapter.raw.size).toBe(0);
    }
  });

  test("refuses a malformed Blob type", async () => {
    const files = withContentType();
    await expect(
      files.upload("x.png", new Blob([PNG], { type: "image/png, text/html" }))
    ).rejects.toMatchObject({ code: "Invalid" });
  });

  test("an empty contentType is no claim, as in the core", async () => {
    // `{ contentType: file.type }` is "" for a file the browser can't type.
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("a.png", PNG, { contentType: "" });
    expect(await typeOf(files, "a.png")).toBe("image/png");
    await expect(
      files.upload("b.png", "<html></html>", { contentType: "" })
    ).rejects.toThrow(
      /is declared "image\/png" but its bytes are "text\/html"/u
    );
    await files.upload("notes.md", "# hi", { contentType: "" });
    expect(await files.exists("notes.md")).toBe(true);
  });

  test("a confirmed type is stored normalized, keeping its parameters", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload("a.png", PNG, { contentType: " IMAGE/PNG " });
    await files.upload("b.svg", "<svg/>", {
      contentType: "Image/SVG+XML; charset=utf-8",
    });
    expect(await typeOf(files, "a.png")).toBe("image/png");
    expect(await typeOf(files, "b.svg")).toBe("image/svg+xml; charset=utf-8");
  });

  test("the polyglot never reaches a validation() allowlist", async () => {
    const adapter = fakeAdapter();

    const files = new Files({
      adapter,
      plugins: [
        contentType({ onMismatch: "reject" }),
        validation({ allowedTypes: ["image/png"] }),
      ],
    });

    await expect(
      files.upload("x.png", PNG, { contentType: "image/png;a=b, text/html" })
    ).rejects.toMatchObject({ code: "Invalid" });
    expect(adapter.raw.size).toBe(0);
  });
});

describe("contentType plugin — XML under a media type", () => {
  const XHTML = `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml"><script>alert(1)</script></html>`;

  test("an XHTML root never passes as an image/*+xml type", async () => {
    const adapter = fakeAdapter();

    const files = new Files({
      adapter,
      plugins: [
        contentType({ onMismatch: "reject", onUnknown: "reject" }),
        validation({ allowedTypes: ["image/*"] }),
      ],
    });

    await expect(
      files.upload("avatar.png", XHTML, { contentType: "image/x+xml" })
    ).rejects.toThrow(/its bytes are "application\/xhtml\+xml"/u);
    expect(adapter.raw.size).toBe(0);
  });

  test("correct mode relabels it to its real type", async () => {
    const files = withContentType();
    await files.upload("avatar", XHTML, { contentType: "image/x+xml" });
    expect(await typeOf(files, "avatar")).toBe("application/xhtml+xml");
  });

  test("an XHTML root needs the exact type, not just any XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload("feed.rss", XHTML, { contentType: "application/rss+xml" })
    ).rejects.toThrow(/its bytes are "application\/xhtml\+xml"/u);
    await expect(
      files.upload("logo.svg", XHTML, { contentType: "image/svg+xml" })
    ).rejects.toThrow(/its bytes are "application\/xhtml\+xml"/u);
  });

  test("generic XML never agrees with a media-typed XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    // Script nested below an innocuous root still runs when a browser
    // renders the document, so the image label is refused.
    const nested = `<?xml version="1.0"?><x><s:script xmlns:s="http://www.w3.org/1999/xhtml">alert(1)</s:script></x>`;

    for (const declared of ["image/x+xml", "video/x+xml", "audio/x+xml"]) {
      // eslint-disable-next-line no-await-in-loop -- each claim is inspected on its own
      await expect(
        files.upload("a", nested, { contentType: declared })
      ).rejects.toThrow(/its bytes are "application\/xml"/u);
    }
  });

  test("an SVG whose root sits past the window keeps image/svg+xml", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await files.upload(
      "logo.svg",
      `<?xml version="1.0"?><!-- ${"x".repeat(600)} --><svg/>`
    );
    expect(await typeOf(files, "logo.svg")).toBe("image/svg+xml");
  });

  test("an XHTML root after a leading comment is classified under an XML claim", async () => {
    const files = withContentType({ onMismatch: "reject" });
    await expect(
      files.upload(
        "feed.rss",
        `<!-- x --><x xmlns="http://www.w3.org/1999/xhtml"><script/></x>`
      )
    ).rejects.toThrow(/its bytes are "application\/xhtml\+xml"/u);
  });

  test("an XML root with no prolog is classified under an XML claim", async () => {
    // The `<?xml` prolog is optional, so leaving it off must not turn an
    // XHTML- or SVG-namespaced root into "unknown" bytes that keep the claim.
    const files = withContentType({ onMismatch: "reject" });
    const xhtml = `<x:html xmlns:x="http://www.w3.org/1999/xhtml"><x:script>alert(1)</x:script></x:html>`;
    const svg = `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "x"><svg xmlns="http://www.w3.org/2000/svg"><script/></svg>`;
    await expect(
      files.upload("feed.xml", xhtml, { contentType: "application/xml" })
    ).rejects.toThrow(/its bytes are "application\/xhtml\+xml"/u);
    await expect(
      files.upload("feed.xml", svg, { contentType: "text/xml" })
    ).rejects.toThrow(/its bytes are "image\/svg\+xml"/u);
    await expect(
      files.upload("a", `<x><s:script xmlns:s="urn:x"/></x>`, {
        contentType: "image/x+xml",
      })
    ).rejects.toThrow(/its bytes are "application\/xml"/u);
  });

  test("a prolog-less XML root is relabeled in correct mode, and plain XML keeps its type", async () => {
    const files = withContentType();
    await files.upload(
      "feed.xml",
      `<s:svg xmlns:s="http://www.w3.org/2000/svg"><s:script/></s:svg>`
    );
    expect(await typeOf(files, "feed.xml")).toBe("image/svg+xml");
    await files.upload(
      "atom.xml",
      `<feed xmlns="http://www.w3.org/2005/Atom"/>`
    );
    expect(await typeOf(files, "atom.xml")).toBe("application/xml");
  });

  test("a prolog-less root stays unknown without an XML claim", async () => {
    const files = withContentType({ onUnknown: "reject" });
    await expect(
      files.upload("notes.txt", `<feed xmlns="http://www.w3.org/2005/Atom"/>`)
    ).rejects.toThrow(/could not identify/u);
  });
});

test("text that starts with BM is not taken for a bitmap", async () => {
  const files = withContentType({ onMismatch: "reject" });
  await files.upload("health.csv", "BMI,weight\n22,70\n", {
    contentType: "text/csv",
  });
  expect(await typeOf(files, "health.csv")).toBe("text/csv");
});
