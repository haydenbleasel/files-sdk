import type { S3Client } from "@aws-sdk/client-s3";
import type { AwsClient } from "aws4fetch";

import type { Adapter } from "../index.js";
import { hasDotSegment } from "../internal/core.js";
import { refusedKey } from "../internal/key-guard.js";
import { s3Server } from "../internal/s3-server.js";

export interface SeaweedfsAdapterOptions {
  /** SeaweedFS bucket name. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * SeaweedFS S3 gateway URL, e.g. `http://localhost:8333` (the `-s3.port`;
   * the filer and master listen on other ports). Include the scheme —
   * `http://` for local dev, `https://` in production.
   */
  endpoint: string;
  /**
   * Static credentials. Falls back to `SEAWEEDFS_ACCESS_KEY_ID`; required if
   * that env var isn't set. The `AWS_ACCESS_KEY_ID` the server itself reads is
   * deliberately not a fallback, since it usually holds a real AWS key.
   */
  accessKeyId?: string;
  /**
   * Static credentials. Falls back to `SEAWEEDFS_SECRET_ACCESS_KEY`; required
   * if that env var isn't set.
   */
  secretAccessKey?: string;
  /**
   * SigV4 region used for signing. Defaults to `us-east-1`. SeaweedFS accepts
   * any region unless the gateway runs with `-s3.region` (or `S3_REGION`), in
   * which case it refuses signatures for a different one — pass the same
   * value here.
   */
  region?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `true` — virtual-hosted requests need the gateway's
   * domain name and a wildcard DNS record configured.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` — appropriate for a bucket that allows anonymous
   * reads or a reverse proxy in front of SeaweedFS. When unset, `url()` falls
   * back to a presigned GetObject (default expiry: 1 hour). An explicit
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
   * Both engines keep SeaweedFS's defaults — path-style addressing, the
   * `us-east-1` signing region, `SeaweedFS error` labels — which is what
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

export type SeaweedfsAdapter = Adapter<S3Client | AwsClient>;

/**
 * SeaweedFS files objects by path and cleans each key like one: `/a.txt` and
 * `a.txt` are one object, as are `a//b`, `a\b` and `a/b`.
 */
const isRewritten = (key: string): boolean =>
  key.startsWith("/") ||
  key.includes("//") ||
  key.includes("\\") ||
  hasDotSegment(key);

export const seaweedfs: (opts: SeaweedfsAdapterOptions) => SeaweedfsAdapter =
  s3Server({
    env: [["SEAWEEDFS_ACCESS_KEY_ID", "SEAWEEDFS_SECRET_ACCESS_KEY"]],
    exampleEndpoint: "http://localhost:8333",
    label: "SeaweedFS",
    name: "seaweedfs",
    refuse: (key) =>
      isRewritten(key)
        ? refusedKey(
            "seaweedfs",
            key,
            'has a leading "/", a "//", a "\\\\" or a "." or ".." segment. SeaweedFS cleans keys like file paths, so the request would address a different object.'
          )
        : undefined,
    region: "us-east-1",
  });
