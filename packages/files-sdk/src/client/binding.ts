// Shared by the Vue and Svelte bindings, which read their options once, when
// the composable or the stores are created. (React's change with each render,
// so it builds its own client.) Each binding keeps the state in its own
// reactive primitives; nothing here imports a framework. Internal: not
// re-exported from `files-sdk/client`.

import type { UploadManyResult } from "../index.js";
import { emitHook } from "../internal/emit-hook.js";
import { FilesError } from "../internal/errors.js";
import { isString } from "../internal/is.js";
import { mergeSignals } from "../internal/retry.js";
import { createFilesClient } from "./files-client.js";
import type { FileUploadState } from "./progress.js";
import {
  recordUnder,
  rememberCall,
  rememberIteration,
  signalledClient,
  signalledFetch,
} from "./remember.js";
import { defaultTransport } from "./transport.js";
import type {
  FilesClient,
  FilesClientConfig,
  NativeFileRef,
  UploadBody,
  UploadCallOptions,
  UploadManyCallOptions,
  UploadManyClientItem,
  UploadOutcome,
} from "./types.js";
import { createUploadLedger } from "./upload-ledger.js";

/** The client a query (`useList`, `useFile`, `useSearch`) reads through. */
export const createQueryClient = (config?: FilesClientConfig): FilesClient =>
  createFilesClient({
    endpoint: config?.endpoint,
    fetchImpl: config?.fetchImpl,
    headers: config?.headers,
    transport: config?.transport,
  });

/** Where a binding keeps what its `useFiles` calls report. */
export interface BindingState {
  setError: (error: FilesError | undefined) => void;
  /** How many `upload()` calls are running. */
  setInFlight: (count: number) => void;
  setUploads: (uploads: readonly FileUploadState[]) => void;
}

export interface BoundClient extends FilesClient {
  abort: (cause?: unknown) => void;
  reset: () => void;
}

/**
 * The client behind `useFiles`: every verb records its failure in `state`,
 * `upload()` its progress too, and `abort()` stops whatever is running until
 * `reset()` re-arms it.
 */
export const createBoundClient = (
  opts: FilesClientConfig & { signal?: AbortSignal },
  state: BindingState
): BoundClient => {
  let root = new AbortController();
  let inFlight = 0;
  const ledger = createUploadLedger();
  const baseFetch = opts.fetchImpl ?? fetch;

  const mergedSignal = (extra?: AbortSignal): AbortSignal => {
    const signals = [root.signal];

    if (opts.signal) {
      signals.push(opts.signal);
    }

    if (extra) {
      signals.push(extra);
    }

    // SAFETY: `mergeSignals` omits `signal` only for an empty list, and
    // `signals` always starts with the root controller's.
    return mergeSignals(signals).signal as AbortSignal;
  };

  const client = signalledClient(
    createFilesClient({
      concurrency: opts.concurrency,
      endpoint: opts.endpoint,
      fetchImpl: signalledFetch(baseFetch, mergedSignal),
      headers: opts.headers,
      transport: (req) =>
        (opts.transport ?? defaultTransport(baseFetch))({
          ...req,
          signal: mergedSignal(req.signal),
        }),
    }),
    mergedSignal
  );

  const recorder = () => recordUnder(() => root, state.setError);

  const remember = <T>(run: () => Promise<T>): Promise<T> =>
    rememberCall(run, recorder());

  // Folds every report into the ledger (so `uploads` accumulates across
  // calls), and hands the client the merged signal so an `abort()` settles
  // the file as "aborted" rather than "error".
  const trackProgress = (
    base?: UploadCallOptions & UploadManyCallOptions
  ): UploadCallOptions & UploadManyCallOptions => ({
    ...base,
    onProgress: (p, perFile) => {
      state.setUploads(ledger.report(perFile));
      emitHook(base?.onProgress, p, perFile);
    },
    signal: mergedSignal(base?.signal),
  });

  // Mirrors the client's three `upload` overloads, dispatching on the same
  // argument shapes so progress tracking can be threaded into each.
  const upload = async (
    a: Blob | NativeFileRef | string | UploadManyClientItem[],
    b?: UploadBody | UploadCallOptions | UploadManyCallOptions,
    c?: UploadCallOptions
  ): Promise<UploadOutcome | UploadManyResult> => {
    const record = recorder();
    inFlight += 1;
    state.setInFlight(inFlight);
    state.setError(undefined);

    try {
      if (Array.isArray(a)) {
        // SAFETY: the bulk overload pairs an item array with `UploadManyCallOptions`.
        const bulkOpts = b as UploadManyCallOptions | undefined;

        return await client.upload(a, trackProgress(bulkOpts));
      }

      if (isString(a)) {
        // SAFETY: the keyed overload pairs a key with its `UploadBody`.
        return await client.upload(a, b as UploadBody, trackProgress(c));
      }

      // SAFETY: the keyless overload pairs a file with `UploadCallOptions`.
      const callOpts = b as UploadCallOptions | undefined;

      return await client.upload(a, trackProgress(callOpts));
    } catch (error) {
      const wrapped = FilesError.wrap(error);
      record(wrapped);
      throw wrapped;
    } finally {
      inFlight -= 1;
      state.setInFlight(inFlight);
    }
  };

  // SAFETY: `delete` / `download` / `exists` / `head` are overloaded (single
  // vs. bulk) and each shim forwards its arguments to the client's matching
  // overload untouched; `upload` re-implements the client's overload set on the
  // same argument shapes. The casts restore the overload signatures the client
  // declares.
  return {
    ...client,
    abort: (cause?: unknown) => root.abort(cause),
    capabilities: (o) => remember(() => client.capabilities(o)),
    copy: (from, to, o) => remember(() => client.copy(from, to, o)),
    delete: ((k: never, o: never) =>
      remember(() => client.delete(k, o))) as FilesClient["delete"],
    download: ((k: never, o: never) =>
      remember(() => client.download(k, o))) as FilesClient["download"],
    exists: ((k: never, o: never) =>
      remember(() => client.exists(k, o))) as FilesClient["exists"],
    head: ((k: never, o: never) =>
      remember(() => client.head(k, o))) as FilesClient["head"],
    list: (o) => remember(() => client.list(o)),
    listAll: (o) => rememberIteration(client.listAll(o), recorder()),
    move: (from, to, o) => remember(() => client.move(from, to, o)),
    purge: (k, o) => remember(() => client.purge(k, o)),
    reset: () => {
      if (root.signal.aborted) {
        root = new AbortController();
      }

      state.setError(undefined);
      state.setUploads(ledger.clearFinished());
    },
    restoreTrashed: (k, o) => remember(() => client.restoreTrashed(k, o)),
    restoreVersion: (k, v, o) => remember(() => client.restoreVersion(k, v, o)),
    search: (pattern, o) =>
      rememberIteration(client.search(pattern, o), recorder()),
    signedUploadUrl: (k, o) => remember(() => client.signedUploadUrl(k, o)),
    trashed: (o) => remember(() => client.trashed(o)),
    upload: upload as FilesClient["upload"],
    url: (k, o) => remember(() => client.url(k, o)),
    versions: (k, o) => remember(() => client.versions(k, o)),
  };
};
