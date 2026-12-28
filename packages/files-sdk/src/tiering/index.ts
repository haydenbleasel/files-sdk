import { Files, isConditionalOperation, rejectConditional } from "../index.js";
import type {
  Adapter,
  Body,
  DownloadOptions,
  FileInfo,
  FilesOperation,
  FilesPlugin,
  ListOptions,
  ListResult,
  OperationOptions,
  OperationResult,
  PluginNext,
  SignedUpload,
  SignUploadOptions,
  StoredFile,
  UploadOptions,
  UploadResult,
  UrlOptions,
} from "../index.js";
import { callControls } from "../internal/call-controls.js";
import {
  intersectCapabilities,
  noteBackends,
} from "../internal/capabilities.js";
import { FilesError } from "../internal/errors.js";
import { isFunction, isObject, isString } from "../internal/is.js";
import type { JsonValue } from "../internal/json.js";
import { perInstance } from "../internal/per-instance.js";

/** Which of the two stores an object lives in (or should be written to). */
export type Tier = "hot" | "cold";

/**
 * The inputs {@link TieringOptions.route} decides a {@link Tier} from. It's
 * called once per logical operation, on the **caller-facing** key:
 *
 * - on `upload`, with `size` set to the body's declared byte length when it's
 *   known up front (string / `Blob` / `ArrayBuffer` / typed array);
 * - on every other decision (reads, `delete`, the destination of `copy` /
 *   `move`, `signedUploadUrl`, and locating an object), with `size` **omitted**
 *   — those inputs have no body to measure.
 *
 * Write a function whose result is stable for a given key (e.g. routing by key
 * prefix) and reads land on the right tier first try. Route by `size` — which
 * reads can't recompute — and enable {@link TieringOptions.fallback} so a read
 * that misses the guessed tier transparently checks the other.
 */
export interface TierContext {
  /** The caller-facing object key the decision is for. */
  key: string;
  /**
   * Declared body length in bytes, present only on `upload` and only when the
   * body's length is known without consuming it. `undefined` for streaming
   * uploads and on every read / locate decision.
   */
  size?: number;
}

/** Decide which {@link Tier} an operation routes to. See {@link TierContext}. */
export type TierRouter = (context: TierContext) => Tier;

export interface TieringOptions {
  /**
   * The cold tier — a second {@link Adapter} the plugin drives directly (wrapped
   * in its own internal {@link Files}, so cold-tier calls get the same retry,
   * capability gating, and result normalization the hot tier does). The
   * hot tier is the instance's own adapter, reached through the rest of the
   * onion. Configure the cold adapter with its **own** bucket / container; it
   * receives caller-facing keys (the instance `prefix` is **not** applied to
   * it).
   */
  cold: Adapter;
  /**
   * Decide which {@link Tier} each operation routes to. Required — there's no
   * sensible default for "hot vs cold". See {@link TierContext} for what it's
   * handed and when.
   */
  route: TierRouter;
  /**
   * When `true`, treat an object's tier as **discoverable** rather than fixed:
   * a read that misses the routed tier retries the other; `delete` removes the
   * key from both tiers; and an `upload` evicts the copy the other tier held
   * before it, so a re-upload that flips tiers leaves one copy. Turn this on
   * for `size`-based routing or when you move objects between tiers with
   * {@link TieringApi.tier} (e.g. age-based transitions) — anything where the
   * tier isn't a pure function of the key.
   *
   * Defaults to `false`: routing is deterministic, every op touches exactly the
   * one tier {@link TieringOptions.route} names, and there's no extra round-trip
   * — the right choice for prefix / key-based routing.
   */
  fallback?: boolean;
}

/**
 * The methods {@link tiering} grafts onto a {@link Files} instance. A `type`
 * rather than an `interface` so it satisfies the `Record<string, unknown>`
 * constraint on {@link FilesPlugin}'s extension parameter — an interface has no
 * implicit index signature and wouldn't be assignable.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- must be a type alias for the Record<string, unknown> constraint above.
export type TieringApi = {
  /**
   * Report which {@link Tier} currently holds `key`, or `undefined` when neither
   * tier does. Checks the routed tier first, then the other (regardless of
   * {@link TieringOptions.fallback}, so it always gives a definitive answer).
   */
  tierOf: (key: string) => Promise<Tier | undefined>;
  /**
   * Move `key` to `target`, streaming the object across adapters and removing
   * the source copy. A no-op when it's already there. Throws `NotFound` when
   * neither tier holds the key, `Conflict` when the key is written or
   * deleted while it moves, and `ReadOnly` on a read-only instance. This is
   * the lever for age-based transitions: list, check `lastModified`, and
   * `tier(key, "cold")` what's gone cold. Pair it with `fallback: true` so
   * reads still find what you've moved.
   *
   * The move runs directly against the two tiers' adapters, **not** through
   * the instance: hooks and every other plugin (`audit()`, `cache()`,
   * `usage()`, body transforms, …) don't see it. Body-transforming plugins are
   * unaffected (the stored bytes move verbatim), but invalidate caches and
   * record audits yourself if you need them.
   */
  tier: (key: string, target: Tier) => Promise<void>;
};

/**
 * The slice of the {@link Files} surface the tiering engine drives on each tier.
 * A `Files` instance (the cold tier) supplies these directly; the hot tier
 * supplies them by re-routing through the plugin `next`, so both tiers run their
 * verbs the same way.
 */
interface TierRunner {
  exists: (key: string, opts?: OperationOptions) => Promise<boolean>;
  download: (key: string, opts?: DownloadOptions) => Promise<StoredFile>;
  head: (key: string, opts?: OperationOptions) => Promise<FileInfo>;
  url: (key: string, opts?: UrlOptions) => Promise<string>;
  upload: (
    key: string,
    body: Body,
    opts?: UploadOptions
  ) => Promise<UploadResult>;
  delete: (key: string, opts?: OperationOptions) => Promise<void>;
  copy: (from: string, to: string, opts?: OperationOptions) => Promise<void>;
  move: (from: string, to: string, opts?: OperationOptions) => Promise<void>;
  list: (opts?: ListOptions) => Promise<ListResult>;
  signedUploadUrl: (
    key: string,
    opts: SignUploadOptions
  ) => Promise<SignedUpload>;
}

/** Compose a {@link TierRunner} from a {@link Files} instance (the cold tier). */
const runnerFor = (files: Files): TierRunner => ({
  copy: (from, to, opts) => files.copy(from, to, opts),
  delete: (key, opts) => files.delete(key, opts),
  download: (key, opts) => files.download(key, opts),
  exists: (key, opts) => files.exists(key, opts),
  head: (key, opts) => files.head(key, opts),
  list: (opts) => files.list(opts),
  move: (from, to, opts) => files.move(from, to, opts),
  signedUploadUrl: (key, opts) => files.signedUploadUrl(key, opts),
  upload: (key, body, opts) => files.upload(key, body, opts),
  url: (key, opts) => files.url(key, opts),
});

/**
 * Compose a {@link TierRunner} for the hot tier from the plugin `next`. Each
 * verb rebuilds its {@link FilesOperation} and continues inward, so the hot tier
 * keeps the rest of the onion, the instance `prefix`, and the `#run` retry loop.
 */
const runnerViaNext = (next: PluginNext): TierRunner => ({
  copy: (from, to, options) => next({ from, kind: "copy", options, to }),
  delete: (key, options) => next({ key, kind: "delete", options }),
  download: (key, options) => next({ key, kind: "download", options }),
  exists: (key, options) => next({ key, kind: "exists", options }),
  head: (key, options) => next({ key, kind: "head", options }),
  list: (options) => next({ kind: "list", options }),
  move: (from, to, options) => next({ from, kind: "move", options, to }),
  signedUploadUrl: (key, options) =>
    next({ key, kind: "signedUploadUrl", options }),
  upload: (key, body, options) => next({ body, key, kind: "upload", options }),
  url: (key, options) => next({ key, kind: "url", options }),
});

/** Byte length of a body when it's knowable without consuming a stream. */
const declaredSize = (body: Body): number | undefined => {
  if (isString(body)) {
    return new TextEncoder().encode(body).byteLength;
  }

  if (body instanceof Blob) {
    return body.size;
  }

  if (body instanceof ArrayBuffer) {
    return body.byteLength;
  }

  if (ArrayBuffer.isView(body)) {
    return body.byteLength;
  }

  // A ReadableStream has no declared length — route it by key alone.
  return undefined;
};

const isNotFound = (cause: unknown): boolean =>
  cause instanceof FilesError && cause.code === "NotFound";

/**
 * Delete `key` from a tier that may not hold it, resolving to whether it was
 * there to delete. The core contract lets a delete of a missing key either
 * no-op (S3, memory) or throw `NotFound` (Appwrite), so the eviction and
 * cleanup deletes below treat that `NotFound` as "nothing to evict" instead
 * of failing an upload, copy, or delete that has already landed. A no-op
 * delete can't tell, so it reads as present.
 */
const evict = async (
  runner: TierRunner,
  key: string,
  opts?: OperationOptions
): Promise<boolean> => {
  try {
    await runner.delete(key, opts);

    return true;
  } catch (error) {
    if (isNotFound(error)) {
      return false;
    }

    throw error;
  }
};

/** What `runner` holds at `key`, or `undefined` when it holds nothing. */
const headOf = async (
  runner: TierRunner,
  key: string,
  opts?: OperationOptions
): Promise<FileInfo | undefined> => {
  try {
    return await runner.head(key, opts);
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }

    throw error;
  }
};

/** Whether two reads of a key found the same stored object. */
const isSameObject = (a: FileInfo, b: FileInfo): boolean =>
  a.etag === b.etag && a.lastModified === b.lastModified && a.size === b.size;

/**
 * Evict `key` from `loser` once `keeper` holds it. Two writes that overlap can
 * each evict the other's copy, which leaves none. The one that evicts last is
 * sure to find its own gone, so check, and fail rather than report success for
 * an object nobody holds.
 */
const evictFor = async (
  keeper: TierRunner,
  loser: TierRunner,
  key: string,
  opts?: OperationOptions
): Promise<void> => {
  await evict(loser, key, opts);

  if (!(await keeper.exists(key, opts))) {
    throw new FilesError(
      "Conflict",
      `tiering: another write to "${key}" overlapped this one and removed what it stored. Write the object again.`
    );
  }
};

/**
 * Evict the copy `loser` held before a write to `keeper` (`stale`, from
 * {@link headOf}). A copy that has been replaced since then belongs to a write
 * that overlapped this one, so it's left alone.
 */
const evictStale = async (
  keeper: TierRunner,
  loser: TierRunner,
  key: string,
  stale: FileInfo | undefined,
  opts?: OperationOptions
): Promise<void> => {
  const current = stale && (await headOf(loser, key, opts));

  if (stale && current && isSameObject(stale, current)) {
    await evictFor(keeper, loser, key, opts);
  }
};

/** Stable key ordering for the merged listing, matching provider sort order. */
const byKey = (a: FileInfo, b: FileInfo): number => {
  if (a.key < b.key) {
    return -1;
  }

  return a.key > b.key ? 1 : 0;
};

/** The tier an operation didn't route to. */
const otherTier = (tier: Tier): Tier => (tier === "hot" ? "cold" : "hot");

/** Stream an object from one tier to another, preserving type and metadata. */
const transferAcross = async (
  src: TierRunner,
  dst: TierRunner,
  from: string,
  to: string,
  opts?: OperationOptions
): Promise<UploadResult> => {
  // `as: "stream"` is what keeps this a stream: a default download buffers
  // the whole body on most adapters (S3 reads it into memory, fs `readFile`s
  // it), and `file.stream()` would then merely replay that buffer — a
  // multi-GB cross-tier copy would materialize the object in memory.
  const file = await src.download(from, { ...opts, as: "stream" });

  const uploadOpts: UploadOptions = {
    // The caller's `signal` / `timeout` govern the upload leg too — it's the
    // bulk of a cross-tier copy, and without them a hung destination tier
    // would ignore the caller's abort or deadline.
    ...opts,
    contentType: file.contentType,
    ...(file.metadata &&
      Object.keys(file.metadata).length > 0 && { metadata: file.metadata }),
  };

  const body = file.stream();

  try {
    return await dst.upload(to, body, uploadOpts);
  } catch (error) {
    // Release the source: a destination that failed before (or without)
    // draining it would otherwise leave the source tier's response open for
    // as long as the process lives.
    try {
      await body.cancel(error);
    } catch {
      // Locked by the destination adapter, which then owns releasing it.
    }

    throw error;
  }
};

/**
 * One tier's slice of the composite cursor. `cursor` is what to query the tier
 * with next — a provider cursor, or `null` for "from the top" (used when a
 * page wasn't fully emitted and must be re-fetched). A tier with no slot in
 * the composite cursor is fully drained *and* fully emitted.
 */
interface TierCursor {
  cursor?: string | null;
  /** Drop entries (keys and prefixes) `<=` this from the re-fetched page. */
  skip?: string;
}

/** A merged listing's composite cursor: one slot per tier still in play. */
interface ListCursor {
  h?: TierCursor;
  c?: TierCursor;
}

const decodeCursor = (raw: string): ListCursor | undefined => {
  try {
    const parsed: JsonValue = JSON.parse(raw);

    // SAFETY: a tiering cursor is the composite this plugin minted with
    // `JSON.stringify(... satisfies ListCursor)`, so a decoded object carries
    // its slots; every slot read is optional-chained, so a foreign object
    // yields empty slots rather than a crash.
    return isObject(parsed) ? (parsed as ListCursor) : undefined;
  } catch {
    return undefined;
  }
};

/** One tier's fetched (and skip-filtered) page, plus how it was queried. */
interface TierPage {
  items: FileInfo[];
  prefixes: string[];
  /** Provider continuation for the page, when the tier has more. */
  next?: string;
  /** The cursor this page was queried with (`null` = from the top). */
  queriedWith: string | null;
}

/**
 * Fetch one tier's page of a merged listing. A fresh call (no composite
 * cursor) queries from the top; otherwise the tier is queried only while its
 * slot is present (`undefined` once drained-and-emitted), re-applying the
 * slot's `skip` so entries already emitted from a re-fetched page stay out.
 */
const fetchTierPage = async (
  runner: TierRunner,
  base: ListOptions,
  slot: TierCursor | undefined,
  fresh: boolean
): Promise<TierPage | undefined> => {
  if (!fresh && slot === undefined) {
    return undefined;
  }

  const cursor = fresh ? undefined : (slot?.cursor ?? undefined);

  const page = await runner.list(
    cursor === undefined ? base : { ...base, cursor }
  );

  const skip = fresh ? undefined : slot?.skip;

  const items =
    skip === undefined ? page.items : page.items.filter((f) => f.key > skip);

  const prefixes = (page.prefixes ?? []).filter(
    (p) => skip === undefined || p > skip
  );

  return {
    items,
    prefixes,
    queriedWith: cursor ?? null,
    ...(page.cursor !== undefined && { next: page.cursor }),
  };
};

/**
 * The highest key/prefix position a tier's page covers, or `undefined` for an
 * empty page (an empty page with a continuation covers nothing knowable yet).
 */
const pageMax = (page: TierPage): string | undefined => {
  const lastItem = page.items.at(-1)?.key;
  const lastPrefix = page.prefixes.at(-1);

  if (lastItem === undefined) {
    return lastPrefix;
  }

  if (lastPrefix === undefined) {
    return lastItem;
  }

  return lastItem > lastPrefix ? lastItem : lastPrefix;
};

/**
 * A merged-list round's emission decision: exactly one of `bound` (emit
 * entries `<= bound`), `emitAll`, or `emitNone` is set.
 */
interface EmissionBound {
  bound?: string;
  emitAll?: boolean;
  emitNone?: boolean;
}

/**
 * The merged page's emission bound: entries `<= bound` are emitted now,
 * entries above it are held back and re-fetched next round. Bounded by the
 * lowest page-max among tiers that still have more pages, so emission is
 * globally key-ordered across rounds — that ordering is what makes a
 * cross-page duplicate (the same key surfacing from both tiers in different
 * rounds) impossible. `{ emitAll: true }` when every in-play tier is on its
 * final page; `{ emitNone: true }` when a tier returned an empty page with a
 * continuation (its coverage is unknowable, so nothing can safely be emitted).
 */
const emissionBound = (pages: (TierPage | undefined)[]): EmissionBound => {
  let bound: string | undefined;

  for (const page of pages) {
    if (page?.next === undefined) {
      continue;
    }

    const max = pageMax(page);

    if (max === undefined) {
      return { emitNone: true };
    }

    if (bound === undefined || max < bound) {
      bound = max;
    }
  }

  return bound === undefined ? { emitAll: true } : { bound };
};

/** A page split at the emission bound: what to emit, and whether any was held. */
interface PageSplit {
  emit: TierPage;
  held: boolean;
}

/** Split a page's entries into the emitted slice and the held-back slice. */
const splitAtBound = (page: TierPage, bound: EmissionBound): PageSplit => {
  if (bound.emitAll) {
    return { emit: page, held: false };
  }

  if (bound.emitNone) {
    // Holding only applies to a page that actually has entries — the tier
    // that produced the empty page must advance its cursor, or the merged
    // listing would re-fetch the same empty page forever.
    return {
      emit: { ...page, items: [], prefixes: [] },
      held: page.items.length > 0 || page.prefixes.length > 0,
    };
  }

  // SAFETY: `emissionBound` sets exactly one of `emitAll`, `emitNone`, or
  // `bound`; the two flags were ruled out above, so the key bound is present.
  const limit = bound.bound as string;
  const items = page.items.filter((f) => f.key <= limit);
  const prefixes = page.prefixes.filter((p) => p <= limit);

  return {
    emit: { ...page, items, prefixes },
    held:
      items.length < page.items.length ||
      prefixes.length < page.prefixes.length,
  };
};

/** A tier's next composite-cursor slot, or `undefined` when it's finished. */
const nextSlot = (
  page: TierPage,
  held: boolean,
  bound: EmissionBound,
  previousSkip: string | undefined
): TierCursor | undefined => {
  if (held) {
    // Re-fetch the same page next round and drop what was emitted this round
    // (`emitNone` emitted nothing, so the previous skip still stands).
    const skip = bound.emitNone ? previousSkip : bound.bound;

    return { cursor: page.queriedWith, ...(skip !== undefined && { skip }) };
  }

  return page.next === undefined ? undefined : { cursor: page.next };
};

/** One tier's emitted slice and continuation slot for a merged-list round. */
interface TierOutcome {
  emit?: TierPage;
  slot?: TierCursor;
}

const tierOutcome = (
  page: TierPage | undefined,
  bound: EmissionBound,
  previousSkip: string | undefined
): TierOutcome => {
  if (page === undefined) {
    return {};
  }

  const { emit, held } = splitAtBound(page, bound);
  const slot = nextSlot(page, held, bound, previousSkip);

  return { emit, ...(slot !== undefined && { slot }) };
};

/** Interleave both tiers' emitted items, deduped (hot wins), sorted by key. */
const mergeItems = (pages: (TierPage | undefined)[]): FileInfo[] => {
  const seen = new Set<string>();
  const items: FileInfo[] = [];

  for (const page of pages) {
    for (const file of page?.items ?? []) {
      if (!seen.has(file.key)) {
        seen.add(file.key);
        items.push(file);
      }
    }
  }

  return items.toSorted(byKey);
};

/** Union both tiers' emitted delimiter prefixes, sorted. */
const mergePrefixes = (pages: (TierPage | undefined)[]): string[] => {
  const set = new Set<string>();

  for (const page of pages) {
    for (const prefix of page?.prefixes ?? []) {
      set.add(prefix);
    }
  }

  return [...set].toSorted();
};

/**
 * Route by size / prefix / age to a hot and a cold {@link Adapter}, so an
 * `upload` lands in the right store and every read transparently finds it again.
 * The **hot** tier is the instance's own adapter (reached through the rest of
 * the onion); the **cold** tier is a second adapter passed in
 * {@link TieringOptions.cold}. {@link TieringOptions.route} decides per
 * operation.
 *
 * What each verb does:
 * - **`upload`** routes by `route({ key, size })` (`size` is the body's declared
 *   length when known). With `fallback`, it then evicts the copy the other
 *   tier held before it, so a re-upload that flips tiers leaves one copy.
 * - **`download` / `head` / `exists`** consult the routed tier; with
 *   `fallback` they fall through to the other tier on a miss, so `size`-routed
 *   and hand-moved objects are still found.
 * - **`url`** signs against the routed tier; with `fallback` it first locates
 *   the key (an `exists` probe per tier, as needed) and signs against the tier
 *   that holds it, since a presigned URL for the wrong tier is a dead link.
 * - **`delete`** removes the routed tier's copy; with `fallback`, both tiers'.
 * - **`copy` / `move`** locate the source, route the destination by key, and use
 *   a native same-tier op or stream the bytes across when the tiers differ.
 *   With `fallback`, a `move` clears the source key from both tiers.
 * - **`list`** merges a page from each tier, paginating the two independently
 *   via a composite cursor. Keys come back in global key order across pages; a
 *   page may hold fewer than `limit` entries (or up to the sum of both tiers'
 *   limits).
 * - **`signedUploadUrl`** signs against the tier `route({ key })` picks; the
 *   resulting direct upload bypasses the plugin, so it can't be size-routed,
 *   and with `fallback` the other tier's stale copy of the key isn't evicted.
 *
 * It's **body-transparent** — it never buffers or transforms bytes (a cross-tier
 * copy streams) — and adds two methods via `extend`: {@link TieringApi.tierOf}
 * and {@link TieringApi.tier}. Use {@link createFiles} to surface them on the
 * type.
 *
 * `files.capabilities` reports what **both** tiers can do (the hot adapter's
 * flags intersected with the cold one's), and the core gates on that up front:
 * an option the cold tier can't honor — `range`, `metadata`, `cacheControl`,
 * a `delimiter` (a listing merges both tiers) — is refused on every call, not
 * only on cold-routed keys. `serverSideCopy` reads `false`, since a cross-tier
 * copy streams through the process. `events` is the hot tier's format, or
 * `false` with {@link TieringOptions.fallback} (provider events can't be
 * mapped once objects move between tiers).
 *
 * Placement and prefixes:
 * - Place it **last** (innermost) so body-transforming plugins
 *   (`encryption()`, `compression()`) wrap it and apply to **both** tiers.
 * - Address objects by caller-facing keys: the cold adapter does **not** receive
 *   the instance `prefix` (configure its own bucket / container), while the hot
 *   tier — including {@link TieringApi.tierOf} / {@link TieringApi.tier} — does.
 *
 * @param options `{ cold, route, fallback? }` — see {@link TieringOptions}.
 * @example
 * ```ts
 * import { createFiles } from "files-sdk";
 * import { s3 } from "files-sdk/s3";
 * import { tiering } from "files-sdk/tiering";
 *
 * const files = createFiles({
 *   adapter: s3({ bucket: "hot" }), // hot tier
 *   plugins: [
 *     tiering({
 *       cold: s3({ bucket: "cold" }),
 *       // archives go cold; everything else stays hot
 *       route: ({ key }) => (key.startsWith("archive/") ? "cold" : "hot"),
 *     }),
 *   ],
 * });
 *
 * await files.upload("photo.jpg", body); // → hot
 * await files.upload("archive/2019.zip", zip); // → cold
 * await files.download("archive/2019.zip"); // transparently read from cold
 * await files.tier("photo.jpg", "cold"); // age it down (needs fallback: true)
 * ```
 */
export const tiering = (options: TieringOptions): FilesPlugin<TieringApi> => {
  if (!options?.cold) {
    throw new FilesError("Invalid", "tiering: a cold adapter is required");
  }

  if (!isFunction(options.route)) {
    throw new FilesError("Invalid", "tiering: a route function is required");
  }

  const { route } = options;
  const fallback = options.fallback ?? false;
  // The cold adapter's own capability snapshot, read through a plain Files
  // over it (capabilities don't depend on the instance defaults).
  const coldProbe = new Files({ adapter: options.cold });

  const coldFor = (defaults: OperationOptions): TierRunner =>
    runnerFor(new Files({ adapter: options.cold, ...defaults }));

  // Rebuilt in `extend` (the only hook that sees the outer instance) so the
  // cold tier's internal Files inherits its `timeout` / `retries` / `signal`
  // defaults — a hung cold backend is then cut off the same way the hot tier
  // is instead of stalling the operation forever. The default-less runner only
  // stands in until `extend` runs at construction.
  let cold = coldFor({});

  const pick = (hot: TierRunner, tier: Tier): TierRunner =>
    tier === "hot" ? hot : cold;

  /** Find which tier holds `key`, checking the routed one first. */
  const locate = async (
    hot: TierRunner,
    key: string,
    controls?: OperationOptions
  ): Promise<Tier | undefined> => {
    const guess = route({ key });

    if (await pick(hot, guess).exists(key, controls)) {
      return guess;
    }

    return (await pick(hot, otherTier(guess)).exists(key, controls))
      ? otherTier(guess)
      : undefined;
  };

  /** Run a fetch on the routed tier, falling through to the other on a miss. */
  const readThrough = async <T>(
    hot: TierRunner,
    key: string,
    run: (runner: TierRunner) => Promise<T>
  ): Promise<T> => {
    const guess = route({ key });

    if (!fallback) {
      return run(pick(hot, guess));
    }

    try {
      return await run(pick(hot, guess));
    } catch (error) {
      if (isNotFound(error)) {
        return run(pick(hot, otherTier(guess)));
      }

      throw error;
    }
  };

  const existsAcross = async (
    hot: TierRunner,
    key: string,
    opts?: OperationOptions
  ): Promise<boolean> => {
    const guess = route({ key });

    if (await pick(hot, guess).exists(key, opts)) {
      return true;
    }

    if (!fallback) {
      return false;
    }

    return pick(hot, otherTier(guess)).exists(key, opts);
  };

  const uploadRouted = async (
    hot: TierRunner,
    key: string,
    body: Body,
    opts?: UploadOptions
  ): Promise<UploadResult> => {
    const size = declaredSize(body);
    const tier = route({ key, ...(size !== undefined && { size }) });

    if (!fallback) {
      return pick(hot, tier).upload(key, body, opts);
    }

    // Keep a single copy: a re-upload that flips tiers would otherwise leave a
    // stale shadow that a fallback read could surface first.
    const keeper = pick(hot, tier);
    const other = pick(hot, otherTier(tier));
    const controls = callControls(opts);
    const stale = await headOf(other, key, controls);
    const result = await keeper.upload(key, body, opts);
    await evictStale(keeper, other, key, stale, controls);

    return result;
  };

  const deleteRouted = async (
    hot: TierRunner,
    key: string,
    opts?: OperationOptions
  ): Promise<void> => {
    if (fallback) {
      // The key could be in either tier, so delete it from both — a tier that
      // throws `NotFound` for a missing key mustn't stop the other's delete.
      // Only when *both* report `NotFound` is the key gone everywhere; then
      // surface that, as a single backend with the same contract would.
      const routed = route({ key });

      const deleted = [
        await evict(pick(hot, routed), key, opts),
        await evict(pick(hot, otherTier(routed)), key, opts),
      ];

      if (!deleted.includes(true)) {
        throw new FilesError(
          "NotFound",
          `tiering: nothing stored for "${key}"`
        );
      }

      return;
    }

    await pick(hot, route({ key })).delete(key, opts);
  };

  const copyOrMove = async (
    hot: TierRunner,
    from: string,
    to: string,
    isMove: boolean,
    opts?: OperationOptions
  ): Promise<void> => {
    const routed = route({ key: from });

    const srcTier = fallback
      ? ((await locate(hot, from, callControls(opts))) ?? routed)
      : routed;

    // Onto itself, an object stays in the tier that holds it.
    const dstTier = from === to ? srcTier : route({ key: to });
    const src = pick(hot, srcTier);
    const dst = pick(hot, dstTier);

    if (fallback && isMove && from !== to && srcTier === routed) {
      // The other tier can hold a stale copy of the source too, and once this
      // one has moved, reads would find it. Clear it first: after the move, a
      // failed delete would leave a retry to move the stale copy over `to`.
      const other = pick(hot, otherTier(srcTier));

      if (await other.exists(from, opts)) {
        await evict(other, from, opts);
      }
    }

    // Where a stale copy of the destination key could be.
    const shadow = pick(hot, otherTier(dstTier));
    const stale = fallback ? await headOf(shadow, to, opts) : undefined;

    if (srcTier === dstTier) {
      await (isMove ? src.move(from, to, opts) : src.copy(from, to, opts));
    } else {
      await transferAcross(src, dst, from, to, opts);

      if (isMove) {
        await src.delete(from, opts);
      }
    }

    await evictStale(dst, shadow, to, stale, opts);
  };

  /** Merge one page from each tier into a single result with a composite cursor. */
  const listMerged = async (
    hot: TierRunner,
    opts?: ListOptions
  ): Promise<ListResult> => {
    const { cursor: rawCursor, ...base } = opts ?? {};
    const fresh = rawCursor === undefined;
    const parsed = fresh ? undefined : decodeCursor(rawCursor);

    if (!fresh && parsed === undefined) {
      throw new FilesError(
        "Invalid",
        "tiering: invalid list cursor — pass back the cursor a tiering list returned"
      );
    }

    const [hotPage, coldPage] = await Promise.all([
      fetchTierPage(hot, base, parsed?.h, fresh),
      fetchTierPage(cold, base, parsed?.c, fresh),
    ]);

    const bound = emissionBound([hotPage, coldPage]);
    const hotOut = tierOutcome(hotPage, bound, parsed?.h?.skip);
    const coldOut = tierOutcome(coldPage, bound, parsed?.c?.skip);

    const items = mergeItems([hotOut.emit, coldOut.emit]);
    const prefixes = mergePrefixes([hotOut.emit, coldOut.emit]);

    const cursor =
      hotOut.slot === undefined && coldOut.slot === undefined
        ? undefined
        : JSON.stringify({
            ...(hotOut.slot !== undefined && { h: hotOut.slot }),
            ...(coldOut.slot !== undefined && { c: coldOut.slot }),
          } satisfies ListCursor);

    return {
      items,
      ...(prefixes.length > 0 && { prefixes }),
      ...(cursor !== undefined && { cursor }),
    };
  };

  const dispatch = async (
    hot: TierRunner,
    op: FilesOperation
  ): Promise<OperationResult<FilesOperation>> => {
    switch (op.kind) {
      case "upload": {
        return uploadRouted(hot, op.key, op.body, op.options);
      }

      case "download": {
        return readThrough(hot, op.key, (r) => r.download(op.key, op.options));
      }

      case "head": {
        return readThrough(hot, op.key, (r) => r.head(op.key, op.options));
      }

      case "url": {
        if (!fallback) {
          return pick(hot, route({ key: op.key })).url(op.key, op.options);
        }

        // A presigning adapter mints a URL without checking the object
        // exists, so a read-through miss never happens here: sign against
        // the tier that actually holds the key (the routed tier when neither
        // does), or a size-routed / `tier()`-moved object gets a dead link.
        const tier =
          (await locate(hot, op.key, callControls(op.options))) ??
          route({ key: op.key });

        return pick(hot, tier).url(op.key, op.options);
      }

      case "exists": {
        return existsAcross(hot, op.key, op.options);
      }

      // delete / copy / move resolve to no value, like the verbs they run.
      case "delete": {
        await deleteRouted(hot, op.key, op.options);

        return;
      }

      case "copy": {
        await copyOrMove(hot, op.from, op.to, false, op.options);

        return;
      }

      case "move": {
        await copyOrMove(hot, op.from, op.to, true, op.options);

        return;
      }

      case "list": {
        return listMerged(hot, op.options);
      }

      default: {
        // signedUploadUrl: sign against the tier the key would upload to.
        // SAFETY: `Files.signedUploadUrl` requires its options (`expiresIn` is
        // mandatory), so the op always carries a `SignUploadOptions`; the
        // operation type marks them optional only for uniformity with the
        // other verbs.
        return pick(hot, route({ key: op.key })).signedUploadUrl(
          op.key,
          op.options as SignUploadOptions
        );
      }
    }
  };

  // SAFETY: the engine folds `wrap` over the erased `FilesOperation` union and
  // re-narrows the result per call; `dispatch` runs each verb on a tier whose
  // runner is typed to that verb's result, so the non-generic function
  // satisfies the generic `wrap` at each verb.
  const wrap = ((
    op: FilesOperation,
    next: PluginNext
  ): Promise<OperationResult<FilesOperation>> => {
    if (isConditionalOperation(op)) {
      rejectConditional(
        op,
        "tiering",
        "cross-tier routing cannot preserve one native compare-and-set"
      );
    }

    return dispatch(runnerViaNext(next), op);
  }) as NonNullable<FilesPlugin["wrap"]>;

  const plugin: FilesPlugin<TieringApi> = {
    // Advertise only what both tiers can do — any key may route to either,
    // and `list` merges both — so an option the cold tier lacks is refused up
    // front, not only on cold-routed keys. A cross-tier copy streams, so
    // copies aren't reliably server-side. Provider events come from the hot
    // tier and can't be mapped under `fallback` (see `event` below). Every
    // conditional primitive is vetoed (cross-tier routing can't preserve one
    // native compare-and-set), so callers branching on `files.capabilities`
    // don't plan one.
    capabilities: (caps) => ({
      ...intersectCapabilities(caps, coldProbe.capabilities),
      conditional: {
        ...caps.conditional,
        copy: {
          atomicSourceDestination: false,
          destinationCreate: false,
          destinationReplace: false,
          sourceEtag: false,
        },
        create: false,
        delete: false,
        exactRead: false,
        replace: false,
      },
      events: fallback ? false : caps.events,
      serverSideCopy: false,
    }),
    // Provider events come from the hot tier's bucket. With deterministic
    // routing they're accurate for the keys routed there (any other key in
    // that bucket is invisible to the instance). With `fallback`, objects move
    // between tiers, and a hot-tier `deleted` may be a transition to cold —
    // ambiguous without I/O, so refuse rather than report a false delete.
    event: (event) => {
      if (fallback) {
        throw new FilesError(
          "Unsupported",
          "tiering: provider events can't be mapped with fallback: true (a hot-tier delete may be a move to cold); use gateway or events({ sdk: true }) events instead"
        );
      }

      return route({ key: event.key }) === "hot" ? event : null;
    },
    extend: (files) => {
      const { defaults } = files;
      cold = coldFor(defaults);
      noteBackends(files, [coldProbe]);

      // The hot tier, addressed directly for the extend methods (which have no
      // `next`). Built over the instance's own adapter so it never re-enters the
      // tiering wrap — `files.tierOf(...)` would otherwise recurse. The instance
      // `prefix` (and its defaults) must be re-applied here: the wrap path's
      // hot runner goes through `next` (which prefixes), so without it
      // tierOf()/tier() would address different hot-tier keys than every other
      // operation.
      const hot = runnerFor(
        new Files({
          adapter: files.adapter,
          ...defaults,
          ...(files.prefix && { prefix: files.prefix }),
        })
      );

      return {
        tier: async (key, target) => {
          // `hot` / `cold` are internal instances that don't inherit the
          // read-only flag, so refuse here — a read-only view must never move
          // (and so delete) data.
          if (files.isReadOnly) {
            throw new FilesError(
              "ReadOnly",
              "Cannot call tier() on a read-only Files instance."
            );
          }

          // Anything but "hot" picks the cold runner, so an untyped target
          // ("warm", "Cold") on a cold object would copy it onto itself and
          // then delete it.
          if (target !== "hot" && target !== "cold") {
            throw new FilesError(
              "Invalid",
              `tiering: tier() target must be "hot" or "cold", received ${JSON.stringify(target)}`
            );
          }

          const current = await locate(hot, key);

          if (current === undefined) {
            throw new FilesError(
              "NotFound",
              `tiering: nothing stored for "${key}"`
            );
          }

          if (current === target) {
            return;
          }

          const source = pick(hot, current);
          const destination = pick(hot, target);
          const moving = await source.head(key);
          const moved = await transferAcross(source, destination, key, key);
          const left = await headOf(source, key);

          if (!left || !isSameObject(moving, left)) {
            // A new object stays where it was written. Reads try the routed
            // tier first, so the old bytes can't be left there to hide it.
            if (left && target === route({ key }) && moved.etag !== undefined) {
              const copied = await headOf(destination, key);

              if (copied?.etag === moved.etag) {
                await evict(destination, key);
              }
            }

            throw new FilesError(
              "Conflict",
              `tiering: "${key}" was written or deleted while tier() was moving it from the ${current} tier, so the move didn't finish. Check what the key holds before calling tier() again.`
            );
          }

          await evictFor(destination, source, key);
        },
        tierOf: (key) => locate(hot, key),
      };
    },
    name: "tiering",
    wrap,
  };

  return perInstance(plugin, () => tiering(options));
};
