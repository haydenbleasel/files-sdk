// Shared by the React/Vue/Svelte bindings. `useFiles` mirrors every verb's
// failure into its ambient `error`: the promise verbs go through
// `rememberCall`; `listAll`/`search` are async generators whose failures
// surface while the caller iterates, so they need the iteration itself
// wrapped. `signalledClient`, `signalledFetch` and `followSignal` carry the bindings' own abort
// signals into each request. Internal: not re-exported from `files-sdk/client`.

import { FilesError } from "../internal/errors.js";
import { abortError } from "../internal/retry.js";
import type { FilesClient } from "./types.js";

/**
 * Run `run`, passing a failure to `record` as a {@link FilesError} and
 * rethrowing that same normalized error, so the caller's `catch` and the
 * ambient `error` see one value.
 */
export const rememberCall = async <T>(
  run: () => Promise<T>,
  record: (error: FilesError) => void
): Promise<T> => {
  try {
    return await run();
  } catch (error) {
    const failure = FilesError.wrap(error);
    record(failure);
    throw failure;
  }
};

/**
 * `record` for one call, made now under the controller `root()` returns. Once
 * a remount or `reset()` has replaced that controller, the call's failure is
 * the abort that preceded it, and isn't recorded over the fresh state.
 */
export const recordUnder = (
  root: () => AbortController,
  record: (error: FilesError) => void
): ((error: FilesError) => void) => {
  const controller = root();

  return (error) => {
    if (root() === controller) {
      record(error);
    }
  };
};

/**
 * Delegate to `source`, passing any error thrown while it is iterated to
 * `record` (normalized to a {@link FilesError}) before rethrowing it, and
 * resolving to `source`'s own return value. Early `break`/`return` still
 * closes `source`.
 */
export const rememberIteration = <T, R>(
  source: AsyncGenerator<T, R>,
  record: (error: FilesError) => void
): AsyncGenerator<T, R> =>
  (async function* iterate() {
    try {
      // The source's return value (`search`'s `{ truncated }`) passes through.
      return yield* source;
    } catch (error) {
      const failure = FilesError.wrap(error);
      record(failure);
      throw failure;
    }
  })();

/**
 * `baseFetch` with every request run under `signalFor(init.signal)` — the
 * binding's controller merged with the caller's signals. A request that merged
 * signal cancelled rejects with an `aborted` {@link FilesError} rather than
 * the runtime's raw `AbortError` (or bare abort reason), which the client
 * could not otherwise tell apart from a network failure.
 */
export const signalledFetch = (
  baseFetch: typeof fetch,
  signalFor: (extra?: AbortSignal) => AbortSignal
): typeof fetch => {
  const run = async (
    input: RequestInfo | URL,
    init?: RequestInit
  ): Promise<Response> => {
    const signal = signalFor(init?.signal ?? undefined);

    // Checked here too: a custom `fetchImpl` may not look at the signal.
    if (signal.aborted) {
      throw abortError(signal.reason);
    }

    try {
      return await baseFetch(input, { ...init, signal });
    } catch (error) {
      throw signal.aborted ? abortError(signal.reason) : error;
    }
  };

  // SAFETY: the client only ever calls `fetchImpl(input, init)`; the runtime
  // `typeof fetch` also declares static helpers (Bun's `preconnect`) that no
  // client code path reads.
  return run as typeof fetch;
};

/**
 * `client` with each verb run under `signalFor(opts.signal)`, resolved once
 * when the verb is called. `signalledFetch` alone resolves it per request, so
 * a bulk download or `listAll` that outlived an abort would pick up the
 * controller that replaced the aborted one and carry on.
 */
export const signalledClient = (
  client: FilesClient,
  signalFor: (extra?: AbortSignal) => AbortSignal
): FilesClient => {
  const under = <T extends { signal?: AbortSignal }>(
    opts?: T
  ): T & { signal: AbortSignal } => {
    // SAFETY: every verb's options are optional fields next to `signal`, so
    // an omitted options object is an empty `T`.
    const given = (opts ?? {}) as T;

    return { ...given, signal: signalFor(given.signal) };
  };

  // SAFETY: the overloaded verbs (single vs. bulk) forward their key(s)
  // untouched and keep the options' type, so each cast restores the overload
  // signatures the client declares.
  return {
    ...client,
    capabilities: (o) => client.capabilities(under(o)),
    copy: (from, to, o) => client.copy(from, to, under(o)),
    delete: ((k: never, o: never) =>
      client.delete(k, under(o))) as FilesClient["delete"],
    download: ((k: never, o: never) =>
      client.download(k, under(o))) as FilesClient["download"],
    exists: ((k: never, o: never) =>
      client.exists(k, under(o))) as FilesClient["exists"],
    head: ((k: never, o: never) =>
      client.head(k, under(o))) as FilesClient["head"],
    list: (o) => client.list(under(o)),
    listAll: (o) => client.listAll(under(o)),
    move: (from, to, o) => client.move(from, to, under(o)),
    purge: (k, o) => client.purge(k, under(o)),
    restoreTrashed: (k, o) => client.restoreTrashed(k, under(o)),
    restoreVersion: (k, v, o) => client.restoreVersion(k, v, under(o)),
    search: (pattern, o) => client.search(pattern, under(o)),
    signedUploadUrl: (k, o) => client.signedUploadUrl(k, under(o)),
    trashed: (o) => client.trashed(under(o)),
    url: (k, o) => client.url(k, under(o)),
    versions: (k, o) => client.versions(k, under(o)),
  };
};

const nothingToDetach = (): void => {
  // No listener was attached.
};

/**
 * Abort `controller` (with the same reason) when `external` aborts — at once
 * if it already has. Returns the detach, so a query run can drop its listener
 * from a long-lived signal once it settles or is replaced.
 */
export const followSignal = (
  controller: AbortController,
  external: AbortSignal | undefined
): (() => void) => {
  if (external?.aborted) {
    controller.abort(external.reason);
  }

  if (!external || external.aborted) {
    return nothingToDetach;
  }

  const onAbort = () => controller.abort(external.reason);
  external.addEventListener("abort", onAbort, { once: true });

  return () => external.removeEventListener("abort", onAbort);
};
