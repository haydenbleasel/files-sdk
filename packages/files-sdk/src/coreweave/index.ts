import type { S3Client } from "@aws-sdk/client-s3";

import type { Adapter } from "../index.js";
import { s3Compatible } from "../internal/s3-compatible.js";

export interface CoreweaveAdapterOptions {
  /** CoreWeave bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * The bucket's Availability Zone, e.g. `"US-EAST-04A"`. CoreWeave signs with
   * the zone code where S3 has a region; there's no env-var fallback.
   */
  region: string;
  /**
   * Override the CoreWeave endpoint. When unset, defaults to
   * `https://cwobject.com`, which works from anywhere. Inside a CoreWeave
   * cluster, pass `http://cwlota.com` to read through the LOTA cache; URLs
   * signed for that host only work inside the cluster too.
   */
  endpoint?: string;
  /**
   * Static access key ID. Falls back to `COREWEAVE_ACCESS_KEY_ID`; required if
   * that env var isn't set.
   */
  accessKeyId?: string;
  /**
   * Static secret access key. Falls back to `COREWEAVE_SECRET_ACCESS_KEY`;
   * required if that env var isn't set.
   */
  secretAccessKey?: string;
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

export type CoreweaveAdapter = Adapter<S3Client>;

// No `forcePathStyle` option: CoreWeave only serves virtual-hosted requests.
export const coreweave: (opts: CoreweaveAdapterOptions) => CoreweaveAdapter =
  s3Compatible({
    endpoint: "https://cwobject.com",
    env: ["COREWEAVE_ACCESS_KEY_ID", "COREWEAVE_SECRET_ACCESS_KEY"],
    label: "CoreWeave",
    name: "coreweave",
    required: {
      region: 'Pass `region` (the bucket\'s zone, e.g. "US-EAST-04A").',
    },
  });
