// Pause-able / resumable uploads.
//
// `upload()` is single-shot; this module adds a control handle (`UploadControl`,
// an AbortSignal-style object) that callers pass into `upload()` to pause,
// resume, abort, and — via a serializable session token — resume across
// processes after a crash or page reload.
//
// The hard parts (chunk slicing, parallel-vs-sequential dispatch, pause gating,
// per-chunk retry, progress, token wiring) live here in a provider-agnostic
// orchestrator. Each capable adapter only implements a thin {@link
// ResumableDriver} of wire calls. Adapters never touch `UploadControl`; the
// orchestrator mediates, reading and writing the control's private state
// through a module-scoped `WeakMap`.

import type {
  Body,
  MultipartOptions,
  RetryOptions,
  UploadProgress,
  UploadResult,
} from "../index.js";
import { inferContentType } from "./core.js";
import { emitHook } from "./emit-hook.js";
import { FilesError } from "./errors.js";
import { isObject, isString } from "./is.js";
import {
  abortError,
  canRetry,
  maxRetries,
  mergeSignals,
  retryBackoff,
  runWithSignal,
  sleep,
} from "./retry.js";

// =============================================================================
// Serializable session token
// =============================================================================

/**
 * A serializable handle to a provider-side upload session, discriminated by
 * provider family. Produced by {@link UploadControl.toJSON} once a session is
 * established; persist it (disk, `localStorage`, a DB) and rehydrate it with
 * {@link UploadControl.from} to resume the upload in a later process.
 *
 * The shape differs per provider because the resume primitive does: S3 and
 * Azure track discrete parts/blocks (so the part size is pinned in the token —
 * resumed part boundaries must line up), while GCS, OneDrive, and Dropbox track
 * a byte offset against an opaque session URL/id.
 */
export type ResumableUploadSession =
  | {
      provider: "s3";
      bucket: string;
      key: string;
      uploadId: string;
      partSize: number;
    }
  | { provider: "gcs"; bucket: string; key: string; uri: string }
  | { provider: "google-drive"; key: string; uri: string }
  | {
      provider: "azure";
      container: string;
      blob: string;
      blockSize: number;
      contentType: string;
      // Marks this upload's own blocks. Tokens saved by older versions lack it.
      uploadId?: string;
    }
  | { provider: "onedrive"; itemPath: string; uploadUrl: string }
  | {
      provider: "dropbox";
      path: string;
      sessionId: string;
      offset: number;
      contentType: string;
    }
  | {
      provider: "vercel-blob";
      key: string;
      storageKey: string;
      uploadId: string;
      partSize: number;
      contentType: string;
      // Vercel Blob exposes no "list parts", so completed parts are tracked
      // in the token itself (the driver appends to this as each part lands).
      parts: PartMeta[];
    }
  | { provider: "fs"; key: string; tempPath: string; contentType: string }
  | { provider: "memory"; key: string; uploadId: string; contentType: string }
  | { provider: "ftp"; key: string }
  | { provider: "sftp"; key: string }
  | { provider: "bun-s3"; key: string; uploadId: string; contentType: string }
  | { provider: "supabase"; key: string; uri: string; contentType: string }
  | {
      provider: "appwrite";
      key: string;
      fileId: string;
      contentType: string;
      offset: number;
    }
  | {
      provider: "cloudinary";
      key: string;
      uploadId: string;
      contentType: string;
      offset: number;
    }
  | { provider: "box"; key: string; uploadId: string; contentType: string };

/** The lifecycle state of an {@link UploadControl}. */
export type UploadControlStatus =
  | "idle"
  | "uploading"
  | "paused"
  | "completed"
  | "aborted"
  | "error";

// =============================================================================
// UploadControl
// =============================================================================

interface ControlInternals {
  status: UploadControlStatus;
  loaded: number;
  total?: number;
  session?: ResumableUploadSession;
  paused: boolean;
  resumeWaiters: (() => void)[];
  abortController: AbortController;
  /** Set by the orchestrator once a provider session exists; discards it. */
  discard?: () => Promise<void>;
  /** One control drives at most one upload. */
  consumed: boolean;
}

// Private state lives off-instance so the orchestrator (this module) can read
// and mutate it without exposing setters on the public class.
const internals = new WeakMap<UploadControl, ControlInternals>();

const stateOf = (control: UploadControl): ControlInternals =>
  // SAFETY: the `UploadControl` constructor registers every instance in
  // `internals`, and this is only ever called with such an instance, so the
  // entry always exists.
  internals.get(control) as ControlInternals;

/**
 * A handle for pausing, resuming, aborting, and serializing a single
 * {@link UploadOptions.control resumable upload}. Construct one and pass it to
 * `upload()`; the SDK populates {@link session} as soon as the provider session
 * is created, so `pause()` then `toJSON()` captures resumable state even before
 * the first chunk lands.
 *
 * A control drives one upload. To resume in a new process, persist
 * `toJSON()` and rehydrate with {@link UploadControl.from}.
 */
export class UploadControl {
  constructor() {
    internals.set(this, {
      abortController: new AbortController(),
      consumed: false,
      loaded: 0,
      paused: false,
      resumeWaiters: [],
      status: "idle",
    });
  }

  /**
   * Rebuild a control pre-loaded with a persisted {@link toJSON} token, ready
   * to resume. Pass it to `upload()` with the same body — the SDK discovers
   * what already landed server-side and uploads only the rest. To give up on
   * the session instead, pass the token to `files.abortUpload(key, token)`:
   * this control's own `abort()` can't reach the provider until `upload()`
   * hands it an adapter.
   */
  static from(session: ResumableUploadSession): UploadControl {
    const control = new UploadControl();
    stateOf(control).session = session;

    return control;
  }

  /** Lifecycle state — see {@link UploadControlStatus}. */
  get status(): UploadControlStatus {
    return stateOf(this).status;
  }

  /** Cumulative bytes confirmed uploaded so far. */
  get loaded(): number {
    return stateOf(this).loaded;
  }

  /** Total bytes to upload, once known. */
  get total(): number | undefined {
    return stateOf(this).total;
  }

  /** The current session token, or `undefined` before one is established. */
  get session(): ResumableUploadSession | undefined {
    return stateOf(this).session;
  }

  /** The session token to persist for a later {@link UploadControl.from} resume. */
  toJSON(): ResumableUploadSession | undefined {
    return stateOf(this).session;
  }

  /**
   * Stop dispatching new chunks. In-flight chunks settle; the `upload()`
   * promise stays pending until {@link resume}. The session is preserved, so
   * you can `toJSON()` and persist it here. On providers that store the object
   * as its last chunk arrives, a pause during that chunk is too late to hold it.
   */
  pause(): void {
    const state = stateOf(this);

    if (state.status === "completed" || state.status === "aborted") {
      return;
    }

    state.paused = true;

    if (state.status === "uploading") {
      state.status = "paused";
    }
  }

  /** Continue a paused upload. */
  resume(): void {
    const state = stateOf(this);

    if (!state.paused) {
      return;
    }

    state.paused = false;

    if (state.status === "paused") {
      state.status = "uploading";
    }

    const waiters = state.resumeWaiters;
    state.resumeWaiters = [];

    for (const wake of waiters) {
      wake();
    }
  }

  /**
   * Cancel the upload **and** discard the provider-side session (a partial
   * upload left behind by `pause()` can be billed/retained by the provider).
   * The `upload()` promise rejects with an aborted {@link FilesError}. Terminal:
   * the session can no longer be resumed.
   *
   * To cancel but *keep* the session for a later resume, abort via
   * {@link OperationOptions.signal} instead.
   *
   * The discard needs the adapter, which a control only has while `upload()`
   * is driving it. A control rebuilt with {@link UploadControl.from} that
   * hasn't been passed to `upload()` can only mark itself aborted; to discard
   * a persisted session, call `files.abortUpload(key, token)` instead.
   */
  async abort(cause?: unknown): Promise<void> {
    const state = stateOf(this);

    if (state.status === "completed" || state.status === "aborted") {
      return;
    }

    state.status = "aborted";
    state.paused = false;
    const waiters = state.resumeWaiters;
    state.resumeWaiters = [];

    for (const wake of waiters) {
      wake();
    }

    state.abortController.abort(abortError(cause));

    if (state.discard) {
      try {
        await state.discard();
      } catch {
        // Best-effort cleanup — the upload is already cancelled.
      }
    }

    // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined clears the session slot; null would not match the optional session field
    state.session = undefined;
  }
}

// =============================================================================
// Driver contract (adapter side)
// =============================================================================

/** A completed part/block, tracked so the upload can be finalized. */
export interface PartMeta {
  partNumber: number;
  size: number;
  /** Entity tag, where the provider returns one per part (S3). */
  etag?: string;
}

/** Per-upload knobs an adapter's {@link Adapter.resumableUpload} receives. */
export interface ResumableDriverOptions {
  multipart?: boolean | MultipartOptions;
  cacheControl?: string;
  metadata?: Record<string, string>;
}

/**
 * The per-attempt signal the orchestrator hands a driver's session calls. It
 * aborts on the attempt's `timeout`, the caller's `signal`, or
 * `control.abort()`; a driver may pass it to its provider request. The
 * orchestrator stops waiting on it either way.
 */
export interface ResumableCallOptions {
  signal?: AbortSignal;
}

/** What the orchestrator hands a driver's `complete()`. */
export interface ResumableCompleteOptions extends ResumableCallOptions {
  /**
   * For a driver that still calls the provider after the object has committed
   * (S3's `HEAD` for the final metadata): report the upload as done, with the
   * result known so far. A `timeout` or caller `signal` that fires during the
   * rest of `complete()` then resolves with that result, instead of failing an
   * upload that is stored and whose session is gone.
   */
  onCommitted?: (result: UploadResult) => void;
}

interface ResumableDriverBase {
  /**
   * Bytes per part/chunk, finalized by {@link begin} / {@link adopt}. Pinned in
   * the token for part-based providers so resumed boundaries line up.
   */
  readonly partSize: number;
  /** Create the provider session and return its serializable token. */
  begin: (meta: {
    total: number;
    contentType: string;
    signal?: AbortSignal;
  }) => Promise<ResumableUploadSession>;
  /** Resume: load (and validate) a persisted token. Throws on a mismatch. */
  adopt: (session: ResumableUploadSession) => void;
  /** Finalize the upload into an {@link UploadResult}. */
  complete: (
    parts: PartMeta[],
    opts?: ResumableCompleteOptions
  ) => Promise<UploadResult>;
  /** Discard the provider session and any uploaded-but-uncommitted data. */
  discard: () => Promise<void>;
}

/** Parallel, part-numbered providers (S3, Azure block blobs). */
export interface PartsResumableDriver extends ResumableDriverBase {
  readonly mode: "parts";
  /** Discover which parts already landed server-side (for resume). */
  probe: (
    opts?: ResumableCallOptions
  ) => Promise<{ committedParts: PartMeta[] }>;
  uploadPart: (part: {
    partNumber: number;
    data: Uint8Array;
    signal?: AbortSignal;
  }) => Promise<PartMeta>;
}

/** Sequential, offset-based providers (GCS, OneDrive, Dropbox). */
export interface OffsetResumableDriver extends ResumableDriverBase {
  readonly mode: "offset";
  /** Discover the next byte the server expects (for resume). */
  probe: (opts?: ResumableCallOptions) => Promise<{ nextOffset: number }>;
  uploadAt: (chunk: {
    offset: number;
    data: Uint8Array;
    isLast: boolean;
    total: number;
    signal?: AbortSignal;
  }) => Promise<{ nextOffset: number }>;
}

export type ResumableDriver = PartsResumableDriver | OffsetResumableDriver;

// =============================================================================
// Byte source — slice a buffered body by offset, lazily for Blobs
// =============================================================================

interface ByteSource {
  readonly size: number;
  slice: (start: number, end: number) => Promise<Uint8Array>;
}

const STREAM_BODY_MESSAGE =
  "Pausable/resumable uploads require a body with a known length (File, Blob, ArrayBuffer, typed array, or string), not a ReadableStream — a stream can't be re-read to resume.";

const bufferSource = (bytes: Uint8Array): ByteSource => ({
  size: bytes.byteLength,
  slice: (start, end) => Promise.resolve(bytes.subarray(start, end)),
});

/**
 * Wrap a {@link Body} so the orchestrator can read any `[start, end)` slice.
 * Buffered bodies slice synchronously; `Blob`/`File` slice lazily so only the
 * parts in flight are held in memory. A `ReadableStream` is rejected — it can't
 * be re-read, which both pause/resume and cross-process resume require.
 */
export const toByteSource = (body: Body): ByteSource => {
  if (isString(body)) {
    return bufferSource(new TextEncoder().encode(body));
  }

  if (body instanceof Uint8Array) {
    return bufferSource(body);
  }

  if (body instanceof ArrayBuffer) {
    return bufferSource(new Uint8Array(body));
  }

  if (ArrayBuffer.isView(body)) {
    return bufferSource(
      new Uint8Array(body.buffer, body.byteOffset, body.byteLength)
    );
  }

  if (body instanceof Blob) {
    return {
      size: body.size,
      async slice(start, end) {
        return new Uint8Array(await body.slice(start, end).arrayBuffer());
      },
    };
  }

  throw new FilesError("Invalid", STREAM_BODY_MESSAGE);
};

// =============================================================================
// Orchestrator
// =============================================================================

export interface RunResumableOptions {
  driver: ResumableDriver;
  body: Body;
  control: UploadControl;
  multipart?: boolean | MultipartOptions;
  onProgress?: (progress: UploadProgress) => void;
  retries?: RetryOptions;
  timeout?: number;
  /** External abort signals (client default + per-call). */
  signals: AbortSignal[];
  contentTypeHint?: string;
}

const DEFAULT_CONCURRENCY = 4;

const isPositiveInteger = (value: number | undefined): value is number =>
  value !== undefined && Number.isSafeInteger(value) && value > 0;

// `Files` rejects a non-integer `concurrency` before it gets here; this only
// guarantees the worker pool is never sized from one (a pool of `0.5` workers
// rounds to none, and the run would commit an empty part list).
const resolveConcurrency = (
  multipart: boolean | MultipartOptions | undefined
): number => {
  const concurrency = isObject(multipart) ? multipart.concurrency : undefined;

  return isPositiveInteger(concurrency) ? concurrency : DEFAULT_CONCURRENCY;
};

/**
 * Refuse a part size the slicing can't use. A fractional or non-positive size
 * slices empty chunks (an offset loop that never advances) or a negative end
 * (a part list that silently drops the last bytes). `Files` validates the
 * caller's `multipart.partSize`; this also covers a size read back from a
 * resume token or finalized by the driver.
 */
const assertPartSize = (partSize: number): void => {
  if (!isPositiveInteger(partSize)) {
    throw new FilesError(
      "Invalid",
      `resumable upload part size must be a positive integer number of bytes; got ${String(partSize)}`
    );
  }
};

/**
 * Refuse to resume a session that already holds more than the whole body: it
 * was opened for another body, and finalizing it would store that one.
 * `MAX_SAFE_INTEGER` isn't an offset but how a probe says that the session
 * finished, so there's nothing left to send.
 */
const assertWithinBody = (nextOffset: number, total: number): void => {
  if (nextOffset > total && nextOffset !== Number.MAX_SAFE_INTEGER) {
    throw new FilesError(
      "Invalid",
      `the resumable upload session already holds ${nextOffset} bytes, more than this body's ${total}. Resume with the same body, or discard the session with abortUpload().`
    );
  }
};

/**
 * Park until `resume()` / `abort()` wakes the control or any of `signals`
 * aborts. The abort listeners are detached once woken, so a long pause/resume
 * cycle doesn't pile listeners onto a long-lived caller signal.
 */
const parkUntilWoken = (
  state: ControlInternals,
  signals: readonly AbortSignal[]
): Promise<void> =>
  // oxlint-disable-next-line promise/avoid-new -- resolved by resume()/abort() or a signal's abort event, none of which is a promise.
  new Promise<void>((resolve) => {
    const wake = (): void => {
      for (const signal of signals) {
        signal.removeEventListener("abort", wake);
      }

      resolve();
    };

    state.resumeWaiters.push(wake);

    for (const signal of signals) {
      signal.addEventListener("abort", wake, { once: true });
    }
  });

/**
 * Block while paused; throw if aborted. Checked before each chunk dispatch.
 * `signals` are the run's abort signals (the control's own plus the caller's
 * `signal`s): a caller abort while parked rejects the upload — keeping the
 * session for a later resume, like any external abort — instead of leaving
 * `upload()` pending until a `resume()` that may never come.
 * `runSignal` is the run-scoped failure latch: when a sibling worker's part
 * fails permanently, parked workers must wake up and bail instead of waiting
 * for a `resume()` that would march them into a dead run — and must not
 * clobber the control's terminal status back to `"uploading"` on the way out.
 */
const pauseGate = async (
  state: ControlInternals,
  signals: readonly AbortSignal[],
  runSignal?: AbortSignal
): Promise<void> => {
  const wakeOn = runSignal ? [...signals, runSignal] : signals;

  const abortedSignal = (): AbortSignal | undefined =>
    signals.find((signal) => signal.aborted);

  while (
    state.paused &&
    state.status !== "aborted" &&
    // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- `runSignal.aborted` flips externally (sibling worker failure), not in the loop body.
    !runSignal?.aborted &&
    abortedSignal() === undefined
  ) {
    state.status = "paused";
    // oxlint-disable-next-line no-await-in-loop, react-doctor/async-await-in-loop -- blocks until resume()/abort()/a signal wakes it, so the await must stay in the loop.
    await parkUntilWoken(state, wakeOn);
  }

  if (state.status === "aborted") {
    throw abortError(state.abortController.signal.reason);
  }

  if (runSignal?.aborted) {
    return;
  }

  const aborted = abortedSignal();

  if (aborted) {
    throw abortError(aborted.reason);
  }

  state.status = "uploading";
};

/**
 * Throw the control's aborted error if `control.abort()` has landed. Every
 * provider call (including `complete()`) runs under the control's signal, so
 * this only guards the moment after the final call resolved: an abort that
 * lands there must still win over reporting success.
 */
const assertNotAborted = (state: ControlInternals): void => {
  if (state.abortController.signal.aborted) {
    throw abortError(state.abortController.signal.reason);
  }
};

/** Run a single chunk's provider call with per-attempt timeout + retry. */
const attempt = async <T>(
  fn: (signal: AbortSignal | undefined) => Promise<T>,
  opts: RunResumableOptions,
  signals: AbortSignal[]
): Promise<T> => {
  const max = maxRetries(opts.retries, true);

  // oxlint-disable-next-line eslint/no-unreachable-loop -- retry loop: the catch branch falls through to the next attempt, which the rule's CFG can't see
  for (let n = 0; ; n += 1) {
    const runtime = mergeSignals(signals, opts.timeout);

    try {
      // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- retry loop: each attempt must resolve before deciding to retry
      return await runWithSignal(runtime.signal, () => fn(runtime.signal));
    } catch (error) {
      const wrapped = runtime.signal?.aborted
        ? abortError(runtime.signal.reason)
        : FilesError.wrap(error);

      if (!canRetry(wrapped, n, max)) {
        throw wrapped;
      }

      const wait = mergeSignals(signals);

      try {
        // eslint-disable-next-line no-await-in-loop -- sequential backoff between retry attempts.
        await sleep(retryBackoff(opts.retries, n + 1, wrapped), wait.signal);
      } finally {
        wait.cleanup?.();
      }
    } finally {
      runtime.cleanup?.();
    }
  }
};

/** The per-attempt signal as a driver call's options, omitted when unset. */
const callOptions = (
  signal: AbortSignal | undefined
): ResumableCallOptions | undefined => (signal ? { signal } : undefined);

/** The latest `begin()` call, kept so a late session can be discarded. */
interface BeginAttempt {
  begun?: Promise<ResumableUploadSession>;
}

/**
 * Open the provider session through {@link attempt}, so `begin()` honors the
 * per-attempt `timeout`, the caller's `signal`, `control.abort()`, and the
 * retry budget like every chunk does. Only a transient `Provider` failure is
 * retried — never a timeout or abort — so a retry can't race a request that
 * is still in flight. A failed `begin()` could still have opened a session the
 * provider never acknowledged; that one is left to the provider's own cleanup
 * (an S3 lifecycle rule, an expiring session URL), as before.
 *
 * Giving up on a hung `begin()` doesn't stop it, though: a session it opens
 * afterwards has a token nobody holds, so it can be neither resumed nor
 * discarded by the caller. Discard it as soon as it lands. No retry follows an
 * abort or timeout, so the driver holds no newer session this could clobber.
 */
const beginSession = async (
  driver: ResumableDriver,
  meta: { total: number; contentType: string },
  opts: RunResumableOptions,
  signals: AbortSignal[]
): Promise<ResumableUploadSession> => {
  const latest: BeginAttempt = {};

  try {
    return await attempt(
      (signal) => {
        latest.begun = driver.begin({ ...meta, ...(signal && { signal }) });

        return latest.begun;
      },
      opts,
      signals
    );
  } catch (error) {
    const { begun } = latest;

    if (begun && error instanceof FilesError && error.aborted) {
      void (async () => {
        try {
          await begun;
          await driver.discard();
        } catch {
          // Best-effort cleanup: `begin()` failed after all, or the provider
          // refused the cancel and its own session expiry takes over.
        }
      })();
    }

    throw error;
  }
};

/** What {@link finalize} has learned across its attempts. */
interface FinalizeProgress {
  /** Set once a driver reports the object stored (`onCommitted`). */
  committed?: UploadResult;
  firstFailure?: FilesError;
}

/**
 * Finalize through {@link attempt}, with the same per-attempt timeout, abort
 * race, and retry budget as the chunks; an attempt never starts once
 * `control.abort()` has landed. Retrying a transient failure is safe while the
 * session lives, with one catch: when the first attempt committed but its
 * response was lost, the retry finds the session gone (S3's `NoSuchUpload`).
 * Reporting that `NotFound` would claim the upload never happened, so it
 * surfaces as a permanent failure that says the object may exist, with the
 * first failure as its `cause`. Once the driver reports the object committed,
 * nothing that follows fails the upload (`control.abort()` still does, in
 * {@link assertNotAborted}).
 */
const finalize = async (
  driver: ResumableDriver,
  parts: PartMeta[],
  opts: RunResumableOptions,
  signals: AbortSignal[]
): Promise<UploadResult> => {
  const progress: FinalizeProgress = {};

  const onCommitted = (result: UploadResult): void => {
    progress.committed = result;
  };

  try {
    return await attempt(
      async (signal) => {
        try {
          return await driver.complete(parts, {
            ...callOptions(signal),
            onCommitted,
          });
        } catch (error) {
          const wrapped = FilesError.wrap(error);
          const { firstFailure } = progress;

          if (firstFailure === undefined) {
            progress.firstFailure = wrapped;
          } else if (wrapped.code === "NotFound") {
            throw new FilesError(
              "Provider",
              `Finalizing the upload failed (${firstFailure.message}) and the retry found no upload session, so the first attempt may have committed the object. Check it with head() before uploading it again.`,
              firstFailure,
              { permanent: true }
            );
          }

          throw wrapped;
        }
      },
      opts,
      signals
    );
  } catch (error) {
    if (progress.committed) {
      return progress.committed;
    }

    throw error;
  }
};

const runParts = async (
  driver: PartsResumableDriver,
  source: ByteSource,
  state: ControlInternals,
  committed: PartMeta[],
  opts: RunResumableOptions,
  signals: AbortSignal[]
): Promise<UploadResult> => {
  const { partSize } = driver;
  const total = source.size;
  const numParts = Math.max(1, Math.ceil(total / partSize));

  // Trust a probed part only if it is one this body's slicing produces, at
  // the size it produces. Anything else can't belong to this upload: Azure's
  // uncommitted-block list also returns blocks an abandoned upload to the
  // same blob left behind (its block ids are deterministic per part number),
  // and committing those would splice stale bytes into the object. A part
  // that fails the check is simply uploaded again.
  const expectedSize = (partNumber: number): number =>
    Math.min(partSize, total - (partNumber - 1) * partSize);

  const usable = committed.filter(
    (p) =>
      Number.isInteger(p.partNumber) &&
      p.partNumber >= 1 &&
      p.partNumber <= numParts &&
      p.size === expectedSize(p.partNumber)
  );

  const committedByNumber = new Map(usable.map((p) => [p.partNumber, p]));
  const results: PartMeta[] = [...committedByNumber.values()];

  let loaded = results.reduce((sum, p) => sum + p.size, 0);
  state.loaded = loaded;
  emitHook(opts.onProgress, { loaded, total });

  let next = 1;
  // The first part to fail permanently fails the whole run. Without a shared
  // latch, `upload()` would reject while the sibling workers kept slicing and
  // uploading every remaining part in the background (and a later `resume()`
  // could wake paused workers into the dead run). The latch stops new
  // dispatches; the run-scoped abort cancels in-flight sibling attempts.
  let failure: FilesError | undefined;
  const runAbort = new AbortController();
  const workerSignals = [...signals, runAbort.signal];

  const worker = async (): Promise<void> => {
    for (;;) {
      let partNumber: number | undefined;

      while (next <= numParts) {
        const candidate = next;
        next += 1;

        if (!committedByNumber.has(candidate)) {
          partNumber = candidate;
          break;
        }
      }

      if (partNumber === undefined) {
        return;
      }

      // A `const` copy so the narrowing survives into the `attempt` closure.
      const part = partNumber;

      try {
        // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-defer-await -- pauseGate is a synchronization barrier that must block before the failure check; concurrency comes from multiple workers
        await pauseGate(state, signals, runAbort.signal);
      } catch (error) {
        // An abort while parked fails the run through the same latch as a
        // part failure, so sibling workers stop rather than keep uploading.
        failure ??= FilesError.wrap(error);
        runAbort.abort();

        return;
      }

      if (failure !== undefined) {
        return;
      }

      const start = (part - 1) * partSize;

      try {
        // eslint-disable-next-line no-await-in-loop -- slice each part before uploading it, within this worker's serial loop.
        const data = await source.slice(
          start,
          Math.min(start + partSize, total)
        );

        // eslint-disable-next-line no-await-in-loop -- upload each part before advancing this worker to the next.
        const meta = await attempt(
          (signal) =>
            driver.uploadPart({
              data,
              partNumber: part,
              ...(signal && { signal }),
            }),
          opts,
          workerSignals
        );

        results.push(meta);
        loaded += data.byteLength;
        state.loaded = loaded;
        emitHook(opts.onProgress, { loaded, total });
      } catch (error) {
        failure ??= FilesError.wrap(error);
        runAbort.abort();

        return;
      }
    }
  };

  // oxlint-disable-next-line react-doctor/async-defer-await -- this await IS the work (draining all part-upload workers); its side effects, not its value, gate the throw below
  await Promise.all(
    Array.from(
      { length: Math.min(resolveConcurrency(opts.multipart), numParts) },
      worker
    )
  );

  if (failure !== undefined) {
    // oxlint-disable-next-line eslint/no-throw-literal -- always a FilesError, wrapped in the worker catch.
    throw failure;
  }

  results.sort((a, b) => a.partNumber - b.partNumber);

  // Commit only a part list that rebuilds this exact body: every part number
  // from 1 to `numParts` once, each at the size the slicing gives it. A gap
  // or a short part would otherwise finalize a truncated object as success
  // (Azure commits whatever block list it is handed, even an empty one).
  const covers =
    results.length === numParts &&
    results.every(
      (part, index) =>
        part.partNumber === index + 1 &&
        part.size === expectedSize(part.partNumber)
    );

  if (!covers) {
    const landed = results.reduce((sum, p) => sum + p.size, 0);
    throw new FilesError(
      "Provider",
      `resumable upload parts don't add up to the body: ${results.length} of ${numParts} parts, ${landed} of ${total} bytes. Nothing was committed.`,
      undefined,
      { permanent: true }
    );
  }

  // A pause during the last part holds the commit too: nothing is stored yet,
  // and the session is still there to persist.
  await pauseGate(state, signals);

  return finalize(driver, results, opts, signals);
};

/**
 * Offset drivers that store the object in `complete()`, so a pause during the
 * last chunk still holds it. The others' providers store it as that chunk
 * arrives, which finishes the session: a token saved from such a pause could no
 * longer be resumed.
 */
const COMMITS_AT_END = new Set<ResumableUploadSession["provider"]>([
  "box",
  "bun-s3",
  "fs",
  "ftp",
  "memory",
  "sftp",
]);

const runOffset = async (
  driver: OffsetResumableDriver,
  source: ByteSource,
  state: ControlInternals,
  startOffset: number,
  opts: RunResumableOptions,
  signals: AbortSignal[]
): Promise<UploadResult> => {
  const chunkSize = driver.partSize;
  const total = source.size;

  const commit = async (): Promise<UploadResult> => {
    if (state.session && COMMITS_AT_END.has(state.session.provider)) {
      await pauseGate(state, signals);
    }

    return finalize(driver, [], opts, signals);
  };

  if (total === 0) {
    await pauseGate(state, signals);
    await attempt(
      (signal) =>
        driver.uploadAt({
          data: new Uint8Array(),
          isLast: true,
          offset: 0,
          total: 0,
          ...(signal && { signal }),
        }),
      opts,
      signals
    );

    return commit();
  }

  // Clamp: a probe of a session that already finalized server-side reports a
  // sentinel offset past the end (the HTTP driver uses MAX_SAFE_INTEGER), and
  // progress must never report more than `total` loaded.
  let offset = Math.min(startOffset, total);
  state.loaded = offset;
  emitHook(opts.onProgress, { loaded: offset, total });

  while (offset < total) {
    // eslint-disable-next-line no-await-in-loop -- chunks are offset-chained; each depends on the prior nextOffset.
    await pauseGate(state, signals);
    const end = Math.min(offset + chunkSize, total);
    // eslint-disable-next-line no-await-in-loop -- slice the current chunk before uploading it.
    const data = await source.slice(offset, end);
    const isLast = end >= total;
    const current = offset;

    // eslint-disable-next-line no-await-in-loop -- sequential offset upload; nextOffset drives the next iteration.
    const { nextOffset } = await attempt(
      async (signal) => {
        const acknowledged = await driver.uploadAt({
          data,
          isLast,
          offset: current,
          total,
          ...(signal && { signal }),
        });

        // A chunk the server reports as moving the offset nowhere (or
        // backwards, or to `NaN`) means none of it was persisted. Looping
        // on it would re-send forever, so fail the attempt instead: the
        // retry budget re-sends the chunk, as for any transient failure,
        // and a token resume re-probes the true offset.
        if (!(acknowledged.nextOffset > current)) {
          throw new FilesError(
            "Provider",
            `resumable upload made no progress: a ${data.byteLength}-byte chunk at offset ${current} was acknowledged with next offset ${String(acknowledged.nextOffset)}.`
          );
        }

        return acknowledged;
      },
      opts,
      signals
    );

    offset = nextOffset;
    state.loaded = offset;
    emitHook(opts.onProgress, { loaded: offset, total });
  }

  return commit();
};

/**
 * Drive a {@link ResumableDriver} to completion under an {@link UploadControl}:
 * establish (or resume) the session, slice and dispatch chunks honoring
 * pause/abort, retry per chunk, report progress, and finalize. Returns the
 * provider's {@link UploadResult}.
 */
export const runResumableUpload = async (
  opts: RunResumableOptions
): Promise<UploadResult> => {
  const state = stateOf(opts.control);

  if (state.consumed) {
    throw new FilesError(
      "Invalid",
      "This UploadControl has already driven an upload. Use a fresh UploadControl (or UploadControl.from(token)) per upload."
    );
  }

  state.consumed = true;

  if (state.status === "aborted") {
    throw abortError(state.abortController.signal.reason);
  }

  const source = toByteSource(opts.body);
  const total = source.size;
  state.total = total;
  const { driver } = opts;

  let committedParts: PartMeta[] = [];
  let nextOffset = 0;
  // The control's own signal plus the caller's: `begin()`, `probe()`, every
  // chunk, and `complete()` all run under them (and the per-attempt timeout).
  const signals = [state.abortController.signal, ...opts.signals];

  try {
    if (state.session) {
      driver.adopt(state.session);

      // Each branch calls `probe()` separately on purpose: its return type is
      // discriminated by `driver.mode`, so hoisting the call would widen it to
      // a union and lose the narrowing.
      // oxlint-disable-next-line oxc/branches-sharing-code -- see above.
      if (driver.mode === "parts") {
        const probed = await attempt(
          (signal) => driver.probe(callOptions(signal)),
          opts,
          signals
        );

        ({ committedParts } = probed);
      } else {
        const probed = await attempt(
          (signal) => driver.probe(callOptions(signal)),
          opts,
          signals
        );

        ({ nextOffset } = probed);
      }
    } else {
      state.session = await beginSession(
        driver,
        {
          contentType: inferContentType(opts.body, opts.contentTypeHint),
          total,
        },
        opts,
        signals
      );
    }

    state.discard = () => driver.discard();

    // `abort()` may have raced `begin()`/`probe()`: it found no `state.discard`
    // installed yet (so nothing was cleaned up) and cleared the session — and
    // the assignments above just re-populated both on an aborted control,
    // resurrecting a live token and leaking the provider-side session (e.g. a
    // billed S3 multipart upload). Honor abort()'s terminal contract here.
    // (The controller's signal only aborts via `control.abort()`, never via
    // an external `opts.signals` entry.)
    if (state.abortController.signal.aborted) {
      try {
        await driver.discard();
      } catch {
        // Best-effort cleanup — the upload is already cancelled.
      }

      // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined clears the discard/session slots; null would not match their optional fields
      state.discard = undefined;
      // oxlint-disable-next-line sonarjs/no-undefined-assignment -- undefined clears the discard/session slots; null would not match their optional fields
      state.session = undefined;
      throw abortError(state.abortController.signal.reason);
    }

    // `begin()`/`adopt()`/`probe()` have settled, so the part size is final
    // (some drivers can't report it any earlier).
    assertPartSize(driver.partSize);
    assertWithinBody(nextOffset, total);

    const result =
      driver.mode === "parts"
        ? await runParts(driver, source, state, committedParts, opts, signals)
        : await runOffset(driver, source, state, nextOffset, opts, signals);

    // `abort()` may have landed while `complete()` was in flight: it already
    // marked the control aborted and discarded the session, so the finalized
    // upload must not be reported as a success.
    assertNotAborted(state);
    state.status = "completed";
    state.loaded = total;
    emitHook(opts.onProgress, { loaded: total, total });

    return result;
  } catch (error) {
    // `control.abort()` aborts this controller and already set status to
    // "aborted": whatever failed underneath it (the abort itself, or a
    // provider call tripping over the discarded session) surfaces as the
    // abort. Any other failure (a provider error, or an external `signal`
    // abort that preserves the session for resume) is an error.
    if (state.abortController.signal.aborted) {
      throw abortError(state.abortController.signal.reason);
    }

    state.status = "error";
    throw FilesError.wrap(error);
  }
};
