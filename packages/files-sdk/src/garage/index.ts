import type { S3Client } from "@aws-sdk/client-s3";
import type { AwsClient } from "aws4fetch";

import type { Adapter } from "../index.js";
import { refusedKey } from "../internal/key-guard.js";
import { s3Server } from "../internal/s3-server.js";

export interface GarageAdapterOptions {
  /** Garage bucket name or alias. The adapter scopes all operations to it. */
  bucket: string;
  /**
   * Garage's S3 API URL, e.g. `http://localhost:3900` (the `api_bind_addr`
   * under `[s3_api]`; the website and admin APIs listen on other ports).
   * Include the scheme — `http://` for local dev, `https://` in production.
   */
  endpoint: string;
  /**
   * The key ID Garage generated (`GK…`). Falls back to
   * `GARAGE_ACCESS_KEY_ID`, then to the `GARAGE_DEFAULT_ACCESS_KEY` variable
   * that `garage server --default-access-key` reads; required if neither is
   * set.
   */
  accessKeyId?: string;
  /**
   * The key's secret. Falls back to `GARAGE_SECRET_ACCESS_KEY`, then to the
   * `GARAGE_DEFAULT_SECRET_KEY` variable the server reads; required if
   * neither is set.
   */
  secretAccessKey?: string;
  /**
   * SigV4 region used for signing. Defaults to `garage`, the value Garage's
   * own guides configure. It has to equal `s3_region` in `garage.toml`:
   * Garage refuses a signature for any other region.
   */
  region?: string;
  /**
   * Use path-style addressing (`/<bucket>/<key>`) rather than virtual-hosted
   * style. Defaults to `true` — Garage always serves path style, and only
   * accepts virtual-hosted requests once `root_domain` and a wildcard DNS
   * record are configured.
   */
  forcePathStyle?: boolean;
  /**
   * Origin used to build URLs from `url()`. When set, `url(key)` returns
   * `${publicBaseUrl}/${key}` — appropriate for a bucket exposed as a website
   * (`garage bucket website --allow`), which is how Garage serves public
   * files. When unset, `url()` falls back to a presigned GetObject (default
   * expiry: 1 hour). An explicit `url(key, { expiresIn })` or
   * `responseContentDisposition` still presigns.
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
   * Both engines keep Garage's defaults — path-style addressing, the
   * `garage` signing region, `Garage error` labels — which is what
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

export type GarageAdapter = Adapter<S3Client | AwsClient>;

export const garage: (opts: GarageAdapterOptions) => GarageAdapter = s3Server({
  // The SDK-wide `<PROVIDER>_ACCESS_KEY_ID` convention first, then the names
  // the Garage server reads, so one `.env` configures both sides.
  env: [
    ["GARAGE_ACCESS_KEY_ID", "GARAGE_SECRET_ACCESS_KEY"],
    ["GARAGE_DEFAULT_ACCESS_KEY", "GARAGE_DEFAULT_SECRET_KEY"],
  ],
  envNote:
    " (or the server's GARAGE_DEFAULT_ACCESS_KEY + GARAGE_DEFAULT_SECRET_KEY)",
  exampleEndpoint: "http://localhost:3900",
  label: "Garage",
  name: "garage",
  // Moving `a.txt` to `/a.txt` would otherwise delete the only copy.
  refuse: (key) =>
    key.startsWith("/")
      ? refusedKey(
          "garage",
          key,
          'starts with "/". Garage drops a leading slash, so the request would address a different object.'
        )
      : undefined,
  region: "garage",
});
