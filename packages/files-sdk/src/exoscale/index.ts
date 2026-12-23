import type { S3Client } from "@aws-sdk/client-s3";

import type { Adapter } from "../index.js";
import { s3Compatible } from "../internal/s3-compatible.js";

export interface ExoscaleAdapterOptions {
  /** Exoscale bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * Exoscale zone code (Exoscale calls these zones rather than regions),
   * e.g. `"ch-gva-2"` (Geneva), `"ch-dk-2"` (Zurich), `"de-fra-1"`
   * (Frankfurt), `"de-muc-1"` (Munich), `"at-vie-1"` / `"at-vie-2"`
   * (Vienna), `"bg-sof-1"` (Sofia). Drives the endpoint host
   * (`https://sos-<region>.exo.io`); there's no env-var fallback. Doubles
   * as the SigV4 region.
   */
  region: string;
  /**
   * Override the Exoscale endpoint. When unset, defaults to
   * `https://sos-${region}.exo.io`. SOS routes by Host header — the SDK
   * prepends the bucket subdomain for virtual-hosted style.
   */
  endpoint?: string;
  /**
   * Static credentials. Falls back to `EXOSCALE_API_KEY`; required if that
   * env var isn't set.
   */
  accessKeyId?: string;
  /**
   * Static credentials. Falls back to `EXOSCALE_API_SECRET`; required if
   * that env var isn't set.
   */
  secretAccessKey?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `false` — virtual-hosted is canonical for SOS.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing. For public buckets the
   * natural value is `https://sos-${region}.exo.io/${bucket}` (path-style)
   * or `https://${bucket}.sos-${region}.exo.io`; a custom CNAME fronting
   * the bucket also works. When unset, `url()` falls back to a presigned
   * GetObject (default expiry: 1 hour).
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the presigned URLs returned by `url()`
   * when `publicBaseUrl` is not set. Defaults to 3600 (1 hour).
   */
  defaultUrlExpiresIn?: number;
}

export type ExoscaleAdapter = Adapter<S3Client>;

export const exoscale: (opts: ExoscaleAdapterOptions) => ExoscaleAdapter =
  s3Compatible({
    name: "exoscale",
    label: "Exoscale",
    env: ["EXOSCALE_API_KEY", "EXOSCALE_API_SECRET"],
    endpoint: ({ region }) => `https://sos-${region}.exo.io`,
    required: {
      region: 'Pass `region` (e.g. "ch-gva-2"). Exoscale calls these "zones".',
    },
  });
