import { describe, expect, test } from "bun:test";

import {
  assertRangeHonored,
  assertRangeSatisfiable,
  cancelOnAbort,
  collectStream,
  countSent,
  deleteManyWithFallback,
  httpRangeHeader,
  joinPublicUrl,
  mapMany,
  normalizeBody,
  rangedResponseSize,
  rangedSize,
  rangeRequestHeaders,
  streamedRangeSize,
  survivesRawUrlPath,
} from "../src/internal/core.js";
import { FilesError } from "../src/internal/errors.js";

describe("normalizeBody content types", () => {
  test("an untyped Blob falls back to application/octet-stream", async () => {
    // Blob.type is "" (never nullish) when no type was given, so a `??`
    // fallback would let the empty string through to the provider.
    const normalized = await normalizeBody(new Blob(["hi"]));
    expect(normalized.contentType).toBe("application/octet-stream");
  });

  test("a typed Blob keeps its own type", async () => {
    const normalized = await normalizeBody(
      new Blob(["hi"], { type: "image/png" })
    );

    expect(normalized.contentType).toBe("image/png");
  });

  test("the caller's hint beats the Blob type", async () => {
    const normalized = await normalizeBody(
      new Blob(["hi"], { type: "image/png" }),
      "application/json"
    );

    expect(normalized.contentType).toBe("application/json");
  });
});

// A source that yields "ab" once, then stalls, recording its cancellation.
const stalling = (cancelled: unknown[]) =>
  new ReadableStream<Uint8Array>({
    cancel: (reason) => {
      cancelled.push(reason);
    },
    pull: (controller) => {
      controller.enqueue(new TextEncoder().encode("ab"));

      return Promise.withResolvers<undefined>().promise;
    },
  });

const readText = (data: unknown): Promise<string> =>
  // SAFETY: every body these tests pass is one `Response` accepts.
  new Response(data as BodyInit).text();

const chunksOf = (...parts: string[]): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (const part of parts) {
        controller.enqueue(new TextEncoder().encode(part));
      }

      controller.close();
    },
  });

const echo = <T>(data: T): Promise<T> => Promise.resolve(data);

describe("cancelOnAbort", () => {
  test("hands over a body that isn't a stream as it is", async () => {
    const { signal } = new AbortController();
    expect(await cancelOnAbort("a", signal, echo)).toBe("a");
    expect(await cancelOnAbort("a", undefined, echo)).toBe("a");
  });

  test("passes a stream's chunks through", async () => {
    const { signal } = new AbortController();
    expect(await cancelOnAbort(chunksOf("a", "b"), signal, readText)).toBe(
      "ab"
    );
  });

  test("hands a source back unlocked without a signal too", async () => {
    const source = chunksOf("a", "b");

    const refused = cancelOnAbort(source, undefined, async (data) => {
      await (data as ReadableStream<Uint8Array>).getReader().read();

      throw new Error("403");
    });

    await expect(refused).rejects.toThrow("403");
    expect(source.locked).toBe(false);
  });

  test("passes a stream's own failure through", async () => {
    const broken = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error(new Error("source broke"));
      },
    });

    await expect(
      cancelOnAbort(broken, new AbortController().signal, readText)
    ).rejects.toThrow("source broke");
  });

  test("a failed send hands the source back unlocked", async () => {
    const reasons: unknown[] = [];

    const source = new ReadableStream<Uint8Array>({
      cancel(reason) {
        reasons.push(reason);
      },
      pull(controller) {
        controller.enqueue(new Uint8Array(1));
      },
    });

    const refused = cancelOnAbort(
      source,
      new AbortController().signal,
      async (data) => {
        await (data as ReadableStream<Uint8Array>).getReader().read();

        throw new Error("403");
      }
    );

    await expect(refused).rejects.toThrow("403");
    expect(source.locked).toBe(false);
    await source.cancel("unused");
    expect(reasons).toEqual(["unused"]);
  });

  test("a send that fails while the source is stalled hands it back too", async () => {
    const source = new ReadableStream<Uint8Array>();

    const refused = cancelOnAbort(
      source,
      new AbortController().signal,
      async (data) => {
        const read = (data as ReadableStream<Uint8Array>).getReader().read();

        read.catch(() => {});
        await Bun.sleep(1);

        throw new Error("403");
      }
    );

    await expect(refused).rejects.toThrow("403");
    expect(source.locked).toBe(false);
  });

  test("an abort cancels a stalled source and fails the read waiting on it", async () => {
    const controller = new AbortController();
    const reasons: unknown[] = [];

    const stalled = new ReadableStream<Uint8Array>({
      cancel(reason) {
        reasons.push(reason);

        // Nobody is told about this one.
        throw new Error("cancel failed");
      },
    });

    const pending = cancelOnAbort(stalled, controller.signal, readText);
    setTimeout(() => controller.abort("stop"), 5);
    await expect(pending).rejects.toMatchObject({ aborted: true });
    expect(reasons).toEqual(["stop"]);
  });

  test("a signal that has already aborted cancels the source too", async () => {
    const reasons: unknown[] = [];

    const stalled = new ReadableStream<Uint8Array>({
      cancel(reason) {
        reasons.push(reason);
      },
    });

    await expect(
      cancelOnAbort(stalled, AbortSignal.abort("early"), readText)
    ).rejects.toMatchObject({ aborted: true });
    expect(reasons).toEqual(["early"]);
  });

  test("a client that gives up on the body cancels the source", async () => {
    const reasons: unknown[] = [];

    const source = new ReadableStream<Uint8Array>({
      cancel(reason) {
        reasons.push(reason);
      },
    });

    await cancelOnAbort(source, new AbortController().signal, async (data) => {
      await data.cancel("rejected");
    });
    expect(reasons).toEqual(["rejected"]);
  });

  test("an abort after the upload settled leaves the source alone", async () => {
    const controller = new AbortController();
    let cancels = 0;

    const source = new ReadableStream<Uint8Array>({
      cancel() {
        cancels += 1;
      },
    });

    // It never read the stream, so the caller can still use it.
    await cancelOnAbort(source, controller.signal, () => Promise.resolve(null));
    controller.abort();
    expect(cancels).toBe(0);
    expect(source.locked).toBe(false);
  });
});

describe("collectStream", () => {
  test("aborting mid-read cancels the stream instead of returning a cut-off body", async () => {
    const cancelled: unknown[] = [];
    const controller = new AbortController();
    const pending = collectStream(stalling(cancelled), controller.signal);
    await Bun.sleep(0);
    controller.abort("stop");
    await expect(pending).rejects.toBeInstanceOf(FilesError);
    await expect(pending).rejects.toMatchObject({ aborted: true });
    expect(cancelled).toEqual(["stop"]);
  });

  test("an already-aborted signal cancels before reading", async () => {
    const cancelled: unknown[] = [];
    await expect(
      collectStream(stalling(cancelled), AbortSignal.abort("early"))
    ).rejects.toMatchObject({ aborted: true });
    expect(cancelled).toEqual(["early"]);
  });

  test("a source that throws while cancelling still rejects with the abort", async () => {
    const controller = new AbortController();

    const source = new ReadableStream<Uint8Array>({
      cancel: () => {
        throw new Error("cancel failed");
      },
      pull: (streamController) => {
        streamController.enqueue(new TextEncoder().encode("ab"));

        return Promise.withResolvers<undefined>().promise;
      },
    });

    const pending = collectStream(source, controller.signal);
    await Bun.sleep(0);
    controller.abort("stop");
    await expect(pending).rejects.toMatchObject({ aborted: true });
  });
});

describe("joinPublicUrl", () => {
  test("encodes dot segments so URL parsing cannot escape the base path", () => {
    const url = joinPublicUrl("https://cdn.example.com/base", ".././x.txt");
    const parsed = new URL(url);

    expect(url).toBe("https://cdn.example.com/base/%252E%252E/%252E/x.txt");
    expect(parsed.pathname).toBe("/base/%252E%252E/%252E/x.txt");
  });

  test("still encodes ordinary key characters segment by segment", () => {
    expect(joinPublicUrl("https://cdn.example.com/base/", "a b/c+d")).toBe(
      "https://cdn.example.com/base/a%20b/c%2Bd"
    );
  });
});

describe("survivesRawUrlPath", () => {
  test.each([
    "a.txt",
    "dir/a.txt",
    "my file.txt",
    " leading-space.txt",
    "日本語/ファイル.txt",
    "a+b&c=d,e;f:g@h$.txt",
    "/leading-slash.txt",
    "a//b.txt",
    "folder/",
  ])("%j still names itself at the end of a URL path", (key) => {
    expect(survivesRawUrlPath(key)).toBe(true);
  });

  test.each([
    ["a # starts a fragment", "Invoice #42.pdf"],
    ["a ? starts a query", "q?x=1.txt"],
    ["a %xx sequence is decoded by the server", "a%41.txt"],
    ["a lone % is a malformed escape", "100%.txt"],
    ["a backslash becomes a slash", "a\\b.txt"],
    ["a tab is dropped", "a\tb.txt"],
    ["a newline is dropped", "a\nb.txt"],
    ["a trailing space is trimmed", "a.txt "],
    ["a . segment is resolved", "a/./b.txt"],
    ["a .. segment is resolved", "a/../b.txt"],
    ["a leading .. leaves the path it was put under", "../x.txt"],
  ])("%s, so the key is refused", (_label, key) => {
    expect(survivesRawUrlPath(key)).toBe(false);
  });
});

describe("range helpers", () => {
  test("httpRangeHeader renders inclusive and open-ended ranges", () => {
    expect(httpRangeHeader({ end: 99, start: 0 })).toBe("bytes=0-99");
    expect(httpRangeHeader({ start: 1024 })).toBe("bytes=1024-");
  });

  test("rangeRequestHeaders builds a Range header for a range", () => {
    expect(rangeRequestHeaders({ end: 4, start: 2 })).toEqual({
      Range: "bytes=2-4",
    });
  });

  test("rangedSize clamps end past EOF and a start at/after EOF", () => {
    expect(rangedSize(10, { end: 4, start: 2 })).toBe(3);
    expect(rangedSize(10, { start: 7 })).toBe(3);
    // end past EOF is clamped to the last byte.
    expect(rangedSize(5, { end: 99, start: 0 })).toBe(5);
    // start at/after EOF yields 0 rather than a negative length.
    expect(rangedSize(5, { start: 5 })).toBe(0);
    expect(rangedSize(5, { start: 9 })).toBe(0);
  });

  test("a range past the end is Invalid, from a 416 or a known size", () => {
    expect(() => assertRangeSatisfiable(206, "box")).not.toThrow();
    expect(() => assertRangeSatisfiable(416, "box")).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
    expect(streamedRangeSize(5, { start: 4 })).toBe(1);
    expect(() => streamedRangeSize(5, { start: 5 })).toThrow(
      expect.objectContaining({ code: "Invalid" })
    );
  });

  test("rangedResponseSize prefers the Content-Length, else computes it", () => {
    expect(rangedResponseSize("3", 10, { end: 4, start: 2 })).toBe(3);
    // No header → fall back to the computed slice length.
    expect(rangedResponseSize(null, 10, { start: 7 })).toBe(3);
  });

  test("assertRangeHonored passes a 206 and throws on a 200", () => {
    expect(() => assertRangeHonored(206, "provider")).not.toThrow();
    expect(() => assertRangeHonored(200, "provider")).toThrow(FilesError);
    expect(() => assertRangeHonored(200, "provider")).toThrow(
      /ignored the requested byte range/u
    );
  });
});

// These exercise the early-return and stopOnError-success branches of the
// shared bulk engines that no adapter happens to hit (empty input, the
// all-succeed sequential path, and the worker-pool's sparse-array guard).

describe("deleteManyWithFallback", () => {
  test("returns empty result without calling remove for an empty list", async () => {
    let calls = 0;

    const result = await deleteManyWithFallback([], () => {
      calls += 1;

      return Promise.resolve();
    });

    expect(result).toEqual({ results: [] });
    expect(calls).toBe(0);
  });

  test("stopOnError returns every key when all removes succeed", async () => {
    const removed: string[] = [];

    const result = await deleteManyWithFallback(
      ["a", "b", "c"],
      (key) => {
        removed.push(key);

        return Promise.resolve();
      },
      { stopOnError: true }
    );

    expect(result).toEqual({ results: ["a", "b", "c"] });
    expect(removed).toEqual(["a", "b", "c"]);
  });

  test("worker pool skips undefined slots (sparse key array)", async () => {
    // Leave a hole at index 1 so the worker pool reads `keys[1] === undefined`.
    const keys: string[] = ["a"];
    keys[2] = "c";
    const removed: string[] = [];

    const result = await deleteManyWithFallback(keys, (key) => {
      removed.push(key);

      return Promise.resolve();
    });

    expect(result.results).toEqual(["a", "c"]);
    expect(result.errors).toBeUndefined();
    expect(removed).toEqual(["a", "c"]);
  });

  test("a sparse slot doesn't strand later keys at low concurrency", async () => {
    // With one worker, an `undefined` slot used to kill the whole pool —
    // every key after the hole was silently neither deleted nor reported.
    const keys: string[] = ["a"];
    keys[2] = "c";
    const removed: string[] = [];

    const result = await deleteManyWithFallback(
      keys,
      (key) => {
        removed.push(key);

        return Promise.resolve();
      },
      { concurrency: 1 }
    );

    expect(result.results).toEqual(["a", "c"]);
    expect(removed).toEqual(["a", "c"]);
  });
});

describe("mapMany", () => {
  test("stopOnError returns all results when every item succeeds", async () => {
    const result = await mapMany(
      ["a", "b"],
      (item) => item,
      (item) => Promise.resolve(item.toUpperCase()),
      { stopOnError: true }
    );

    expect(result).toEqual({ errors: [], results: ["A", "B"] });
  });

  test("a sparse slot doesn't strand later items at low concurrency", async () => {
    const items: string[] = ["a"];
    items[2] = "c";

    const result = await mapMany(
      items,
      (item) => item,
      (item) => Promise.resolve(item.toUpperCase()),
      { concurrency: 1 }
    );

    expect(result).toEqual({ errors: [], results: ["A", "C"] });
  });
});

describe("countSent", () => {
  test("knows the length of bytes and text up front", () => {
    expect(countSent(new Uint8Array(3)).sent()).toBe(3);
    expect(countSent("é").sent()).toBe(2);
    expect(countSent(new Blob(["hello"])).sent()).toBe(5);
  });

  test("counts a stream as it is read", async () => {
    const { body, sent } = countSent(new Blob(["hello"]).stream());
    expect(sent()).toBe(0);
    expect(await new Response(body).text()).toBe("hello");
    expect(sent()).toBe(5);
  });
});
