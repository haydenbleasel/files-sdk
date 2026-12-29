import { createBoundClient } from "../client/binding.js";
import type {
  AggregateProgress,
  FileUploadState,
  FilesClient,
  FilesClientConfig,
} from "../client/index.js";
// oxlint-disable-next-line react-doctor/no-barrel-import -- public entrypoint; the client barrel is the documented import surface
import { aggregate } from "../client/index.js";
import type { FilesError } from "../internal/errors.js";
import type { ReadableStore } from "./store.js";
import { writable } from "./store.js";

export interface UseFilesOptions extends FilesClientConfig {
  /** External signal merged into every call this binding makes. */
  signal?: AbortSignal;
}

/** `TData`: what the gateway's `onUploadComplete` returns — see `InferUploadData`. */
export interface UseFilesReturn<TData = unknown> extends FilesClient<TData> {
  /** `true` while any `upload()` started here is in flight. */
  isUploading: ReadableStore<boolean>;
  /**
   * One entry per file uploaded through this binding — accumulated across
   * every `upload()` call (keyless, keyed, and each item of a bulk
   * `upload([...])`, concurrent or sequential) until `reset()` clears the
   * finished ones. An entry keeps its position for the file's whole upload and
   * is replaced by a fresh snapshot on each change; its `status` always ends
   * `"success"`, `"error"` (with `error` set), or `"aborted"`.
   */
  uploads: ReadableStore<readonly FileUploadState<TData>[]>;
  /** Aggregate progress over the current `uploads` entries. */
  progress: ReadableStore<AggregateProgress>;
  /** The last error from any verb (including errors thrown while iterating `listAll`/`search`). */
  error: ReadableStore<FilesError | undefined>;
  /**
   * Clear the ambient error and the finished `uploads` entries (in-flight ones
   * stay, as does `isUploading`), and re-arm after an `abort`.
   */
  reset: () => void;
  /** Abort every in-flight call started here (call from `onDestroy`); `cause` becomes the abort reason. */
  abort: (cause?: unknown) => void;
}

export const useFiles = <TData = unknown>(
  opts: UseFilesOptions = {}
): UseFilesReturn<TData> => {
  const error = writable<FilesError | undefined>();
  const uploads = writable<readonly FileUploadState[]>([]);
  const isUploading = writable(false);
  const progress = writable<AggregateProgress>(aggregate([]));

  const client = createBoundClient(opts, {
    setError: error.set,
    setInFlight: (count) => {
      isUploading.set(count > 0);
    },
    setUploads: (next) => {
      uploads.set(next);
      progress.set(aggregate(next));
    },
  });

  const result: UseFilesReturn = {
    ...client,
    error,
    isUploading,
    progress,
    uploads,
  };

  // SAFETY: `TData` only types the `data` each upload relays from the gateway's
  // `onUploadComplete` (see `createFilesClient`); the binding passes that value
  // through untouched, so the result built against `unknown` holds for `TData`.
  return result as UseFilesReturn<TData>;
};
