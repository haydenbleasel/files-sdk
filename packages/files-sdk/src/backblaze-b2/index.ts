import type { S3Client } from "@aws-sdk/client-s3";

import type { Adapter } from "../index.js";
import { s3Compatible } from "../internal/s3-compatible.js";
import { assertNoPostPolicy, withoutPostPolicy } from "../s3/shared.js";

export interface BackblazeB2AdapterOptions {
  /** B2 bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * Backblaze B2 cluster code, e.g. `"us-west-000"`, `"us-west-001"`,
   * `"us-west-002"`, `"us-west-004"`, `"us-east-005"`, `"eu-central-003"`.
   * Drives the endpoint host (`https://s3.<region>.backblazeb2.com`); there's
   * no env-var fallback. Doubles as the SigV4 region. The cluster a bucket
   * lives in is shown in the B2 console; pick the wrong one and you'll see
   * a `301` redirect from B2.
   */
  region: string;
  /**
   * Override the B2 endpoint. When unset, defaults to
   * `https://s3.${region}.backblazeb2.com`. B2 routes by Host header — the
   * SDK prepends the bucket subdomain for virtual-hosted style.
   */
  endpoint?: string;
  /**
   * Static credentials — B2 application key ID. Falls back to
   * `B2_APPLICATION_KEY_ID`; required if that env var isn't set.
   */
  accessKeyId?: string;
  /**
   * Static credentials — B2 application key. Falls back to
   * `B2_APPLICATION_KEY`; required if that env var isn't set.
   */
  secretAccessKey?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `false` — virtual-hosted is canonical for B2.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` and skips signing. For public buckets the
   * natural value is the friendly download URL prefix
   * `https://f<NNN>.backblazeb2.com/file/<bucket>` (look it up in the B2
   * console under your bucket → "Endpoint"), or a custom domain proxied
   * through Cloudflare. When unset, `url()` falls back to a presigned
   * GetObject (default expiry: 1 hour).
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the presigned URLs returned by `url()`
   * when `publicBaseUrl` is not set. Defaults to 3600 (1 hour).
   */
  defaultUrlExpiresIn?: number;
}

export type BackblazeB2Adapter = Adapter<S3Client>;

const s3Api = s3Compatible<BackblazeB2AdapterOptions>({
  name: "backblaze-b2",
  label: "Backblaze B2",
  env: ["B2_APPLICATION_KEY_ID", "B2_APPLICATION_KEY"],
  endpoint: ({ region }) => `https://s3.${region}.backblazeb2.com`,
  required: {
    region: 'Pass `region` (e.g. "us-west-002").',
  },
  // B2 Event Notifications (its own webhook format, not S3's).
  events: { format: "b2" },
});

export const backblazeB2 = (
  opts: BackblazeB2AdapterOptions
): BackblazeB2Adapter => {
  const inner = s3Api(opts);

  return {
    ...inner,
    capabilities: {
      ...inner.capabilities,
      // B2's S3-compatible API lists "browser-based uploads to pre-signed
      // URLs using POST" as unsupported, so the presigned POST the s3 engine
      // would use for `maxSize` fails at upload time; `signedUploadUrl()`
      // rejects it (and a positive `minSize`) up front instead. See
      // https://www.backblaze.com/docs/cloud-storage-s3-compatible-api.
      signedUpload: withoutPostPolicy(inner.capabilities?.signedUpload),
    },
    // `async` so the rejection is a rejected promise, like every other method.
    async signedUploadUrl(key, signOpts) {
      assertNoPostPolicy("backblaze-b2", "Backblaze B2", signOpts);

      return await inner.signedUploadUrl(key, signOpts);
    },
  };
};
