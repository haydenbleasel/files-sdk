import type { S3Client } from "@aws-sdk/client-s3";

import type { Adapter } from "../index.js";
import { s3Compatible } from "../internal/s3-compatible.js";

export interface NebiusAdapterOptions {
  /** Nebius bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * Nebius region ID, e.g. `"eu-north1"` (Finland), `"eu-west1"` (France),
   * `"us-central1"` (Kansas City). Drives the endpoint host
   * (`https://storage.<region>.nebius.cloud`); there's no env-var fallback.
   * Doubles as the SigV4 region.
   */
  region: string;
  /**
   * Override the Nebius endpoint. When unset, defaults to
   * `https://storage.${region}.nebius.cloud`.
   */
  endpoint?: string;
  /**
   * Static access key ID. Falls back to `NEBIUS_ACCESS_KEY_ID`; required if
   * that env var isn't set.
   */
  accessKeyId?: string;
  /**
   * Static secret access key. Falls back to `NEBIUS_SECRET_ACCESS_KEY`;
   * required if that env var isn't set.
   */
  secretAccessKey?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `false`.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing, for a bucket whose policy
   * allows anonymous reads or a CDN in front of it. When unset, `url()` falls
   * back to a presigned GetObject (default expiry: 1 hour).
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the presigned URLs returned by `url()`
   * when `publicBaseUrl` is not set. Defaults to 3600 (1 hour).
   */
  defaultUrlExpiresIn?: number;
}

export type NebiusAdapter = Adapter<S3Client>;

export const nebius: (opts: NebiusAdapterOptions) => NebiusAdapter =
  s3Compatible({
    endpoint: ({ region }) => `https://storage.${region}.nebius.cloud`,
    env: ["NEBIUS_ACCESS_KEY_ID", "NEBIUS_SECRET_ACCESS_KEY"],
    label: "Nebius",
    name: "nebius",
    required: {
      region: 'Pass `region` (e.g. "eu-north1").',
    },
  });
