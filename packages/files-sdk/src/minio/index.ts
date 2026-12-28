import type { S3Client } from "@aws-sdk/client-s3";
import type { AwsClient } from "aws4fetch";

import type { Adapter } from "../index.js";
import { hasDotSegment } from "../internal/core.js";
import { refusedKey, refuseInBulk } from "../internal/key-guard.js";
import type { RefuseKey } from "../internal/key-guard.js";
import { s3Server } from "../internal/s3-server.js";

export interface MinioAdapterOptions {
  /** MinIO bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * MinIO server URL, e.g. `http://localhost:9000`. Include the scheme —
   * `http://` for local dev, `https://` in production.
   */
  endpoint: string;
  /**
   * Static credentials. Falls back to `MINIO_ACCESS_KEY_ID`; required if
   * that env var isn't set.
   */
  accessKeyId?: string;
  /**
   * Static credentials. Falls back to `MINIO_SECRET_ACCESS_KEY`; required if
   * that env var isn't set.
   */
  secretAccessKey?: string;
  /**
   * SigV4 region used for signing. Defaults to `us-east-1`. SigV4 requires
   * some region in the signature, but MinIO ignores it for routing — leave
   * the default unless you've configured per-region buckets.
   */
  region?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `true` for MinIO; flip off only if you've set up
   * per-bucket subdomain routing in front of your server.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` — appropriate for a public bucket policy or
   * a reverse proxy in front of MinIO. When unset, `url()` falls back to
   * a presigned GetObject (default expiry: 1 hour). An explicit
   * `url(key, { expiresIn })` or `responseContentDisposition` still presigns.
   */
  publicBaseUrl?: string;
  /**
   * Default expiry, in seconds, for the presigned URLs returned by
   * `url()` when the call passes no `expiresIn`. Defaults to 3600 (1 hour).
   */
  defaultUrlExpiresIn?: number;
  /**
   * Which HTTP engine backs the adapter.
   *
   * Defaults to `"aws-sdk"`, except on Cloudflare Workers (detected via
   * `navigator.userAgent === "Cloudflare-Workers"`, or the workerd-only
   * `WebSocketPair` global when `navigator` is disabled), where it defaults
   * to `"fetch"` — the aws-sdk engine's XML parsing needs `DOMParser`, which
   * workerd doesn't provide. A Worker that polyfills `DOMParser` keeps the
   * `"aws-sdk"` default. Note the `"fetch"` engine's narrower surface below
   * before relying on the default in a Worker.
   *
   * - `"aws-sdk"`: `@aws-sdk/client-s3` — the full surface, including
   *   multipart/resumable uploads, byte-level upload progress, and batched
   *   `deleteMany`. Requires the `@aws-sdk/*` optional peer dependencies.
   *   Loaded lazily on first use, so `raw` is `undefined` until a method
   *   has run.
   * - `"fetch"`: SigV4-signed `fetch` via `aws4fetch` (~2.5 KB) — no
   *   `@aws-sdk/*` install needed, ideal for Workers and other edge
   *   runtimes. Covers upload, download (+ ranges), head, exists, delete,
   *   list (+ delimiter), server-side copy, presigned `url()`,
   *   `signedUploadUrl()`, and resumable (`control`) uploads. Trade-offs:
   *   `ReadableStream` bodies are buffered before the single PUT,
   *   `multipart` without a `control` throws, bulk
   *   deletes fan out per-key instead of batching, `signedUploadUrl` rejects
   *   `maxSize`, keys with `.`/`..` segments are rejected, and `raw` is an
   *   aws4fetch `AwsClient`.
   *
   * Both engines keep MinIO's defaults — path-style addressing, the
   * `us-east-1` signing region, `MinIO error` labels — which is what
   * reaching for the generic `s3Fetch()` instead would drop.
   */
  client?: "aws-sdk" | "fetch";
  /**
   * Override the `fetch` implementation used by the `"fetch"` client — for
   * tests, or runtimes that hand out a bound/instrumented fetch. Defaults to
   * `globalThis.fetch`. Ignored by the `"aws-sdk"` client.
   */
  fetch?: (request: Request) => Promise<Response>;
}

export type MinioAdapter = Adapter<S3Client | AwsClient>;

/**
 * MinIO resolves dot segments in a batch delete's body, where a URL can't
 * carry them, so deleting `a/../b.txt` that way deleted `b.txt`.
 */
const refuseDotSegments: RefuseKey = (key) =>
  hasDotSegment(key)
    ? refusedKey(
        "minio",
        key,
        'has a "." or ".." path segment. MinIO stores no such key and resolves it to a different object.'
      )
    : undefined;

const server = s3Server({
  env: [["MINIO_ACCESS_KEY_ID", "MINIO_SECRET_ACCESS_KEY"]],
  // S3-shaped bucket notifications (webhook, Kafka, NATS, …).
  events: { format: "s3" },
  exampleEndpoint: "http://localhost:9000",
  label: "MinIO",
  name: "minio",
  region: "us-east-1",
});

export const minio = (opts: MinioAdapterOptions): MinioAdapter => {
  const adapter = server(opts);
  const { deleteMany } = adapter;

  // The fetch engine deletes one key at a time, and refuses these itself.
  if (!deleteMany) {
    return adapter;
  }

  // Assigned rather than spread, which would freeze the lazy `raw` getter.
  // MinIO itself refuses such a key in a URL, so only a batch needs this.
  const deleteBatch = refuseInBulk(deleteMany, refuseDotSegments);

  adapter.deleteMany = (keys, options) =>
    options?.stopOnError
      ? deleteMany(keys, options)
      : deleteBatch(keys, options);

  return adapter;
};
