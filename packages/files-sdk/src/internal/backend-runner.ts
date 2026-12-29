import type {
  Body,
  DownloadOptions,
  FileInfo,
  Files,
  ListOptions,
  ListResult,
  OperationOptions,
  PluginNext,
  SignedUpload,
  SignUploadOptions,
  StoredFile,
  UploadOptions,
  UploadResult,
  UrlOptions,
} from "../index.js";

/**
 * The slice of the {@link Files} surface that `tiering()` and `failover()`
 * drive on each of their backends. The instance's own adapter supplies it
 * through the plugin `next`, every other backend from a `Files` of its own, so
 * all of them run their verbs the same way.
 */
export interface BackendRunner {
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

/** Compose a {@link BackendRunner} from a {@link Files} instance. */
export const runnerFor = (files: Files): BackendRunner => ({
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
 * Compose a {@link BackendRunner} for the instance's own adapter from the plugin
 * `next`. Each verb rebuilds its operation and continues inward, so it keeps
 * the rest of the onion, the instance `prefix`, and the `#run` retry loop.
 */
export const runnerViaNext = (next: PluginNext): BackendRunner => ({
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
