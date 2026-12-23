import type { Storage as StorageClient } from "@google-cloud/storage";
import { Storage } from "@google-cloud/storage";

import type { Adapter } from "../index.js";
import { readEnv } from "../internal/env.js";
import { FilesError } from "../internal/errors.js";
import { gcsBucketAdapter, gcsErrorMapper } from "../internal/gcs-bucket.js";

export interface GCSAdapterOptions {
  /**
   * GCS bucket name. The adapter scopes all operations to it.
   */
  bucket: string;
  /**
   * GCP project ID. Falls back to `GOOGLE_CLOUD_PROJECT` then
   * `GCLOUD_PROJECT`. Optional — Application Default Credentials carry
   * a project ID and the SDK will discover it automatically.
   */
  projectId?: string;
  /**
   * Path to a service-account JSON file. When set, takes precedence over
   * ADC. Mutually exclusive with `credentials` in practice; if both are
   * passed, the SDK uses `credentials`.
   */
  keyFilename?: string;
  /**
   * Inline service-account credentials. Useful when you only have
   * `client_email` + `private_key` available as separate env vars (e.g.
   * Vercel/Netlify) and don't want to materialize a JSON file. When
   * neither this nor `keyFilename` is set, the SDK falls back to ADC
   * (`GOOGLE_APPLICATION_CREDENTIALS`, `gcloud auth`, GCE metadata).
   */
  credentials?: { client_email: string; private_key: string };
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing — appropriate for a
   * public bucket or a CDN in front of GCS. When unset, `url()` falls
   * back to a V4 signed read URL (default expiry: 1 hour). Passing
   * `expiresIn` or `responseContentDisposition` still signs.
   *
   * For a public GCS bucket, the natural value is
   * `https://storage.googleapis.com/<bucket>`.
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the V4 signed URLs returned by
   * `url()` when `publicBaseUrl` is not set. Defaults to 3600 (1 hour).
   * Per-call `url(key, { expiresIn })` overrides. GCS V4 caps at 7 days.
   */
  defaultUrlExpiresIn?: number;
}

export type GCSAdapter = Adapter<StorageClient> & { readonly bucket: string };

export const mapGCSError = gcsErrorMapper("GCS error");

export const gcs = (opts: GCSAdapterOptions): GCSAdapter => {
  const { bucket: bucketName } = opts;

  if (!bucketName) {
    throw new FilesError(
      "Invalid",
      "gcs adapter: missing bucket. Pass `bucket`."
    );
  }

  const projectId =
    opts.projectId ??
    readEnv("GOOGLE_CLOUD_PROJECT") ??
    readEnv("GCLOUD_PROJECT");

  const storage = new Storage({
    ...(projectId && { projectId }),
    ...(opts.keyFilename && { keyFilename: opts.keyFilename }),
    ...(opts.credentials && { credentials: opts.credentials }),
  });

  return gcsBucketAdapter({
    bucket: storage.bucket(bucketName),
    bucketName,
    defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
    mapError: mapGCSError,
    name: "gcs",
    publicBaseUrl: opts.publicBaseUrl,
    raw: storage,
  });
};
