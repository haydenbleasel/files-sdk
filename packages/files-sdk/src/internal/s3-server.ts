import type { S3Client } from "@aws-sdk/client-s3";
import type { AwsClient } from "aws4fetch";

import type { Adapter } from "../index.js";
import { FilesError } from "./errors.js";
import type { EventCapability } from "./events.js";
import { guardKeys } from "./key-guard.js";
import type { RefuseKey } from "./key-guard.js";
import { resolveKeyPair } from "./key-pair.js";
import type { KeyPairNames } from "./key-pair.js";
import { lazyS3Adapter, resolveS3Engine } from "./s3-engine.js";
import type { S3Engine } from "./s3-engine.js";
import { s3FetchAdapter } from "./s3-fetch.js";
// Note: the s3 engine is *not* imported here. The aws-sdk path loads it via
// `lazyS3Adapter` on first use so that a Worker bundle on the fetch path
// never pulls in @aws-sdk/client-s3 (~500KB+) — see #155.

/**
 * The options every self-hosted S3 server's adapter takes. Each one declares
 * its own interface, with docs that name the server's ports, regions and env
 * vars; this is the shape they share.
 */
export interface S3ServerOptions {
  accessKeyId?: string;
  bucket: string;
  client?: S3Engine;
  defaultUrlExpiresIn?: number;
  endpoint: string;
  fetch?: (request: Request) => Promise<Response>;
  forcePathStyle?: boolean;
  publicBaseUrl?: string;
  region?: string;
  secretAccessKey?: string;
}

export interface S3ServerConfig {
  /** Adapter name: the subpath slug. */
  name: string;
  /** Replaces "S3" in the fallback message of a `Provider` error. */
  label: string;
  /** Env var pairs the credentials fall back to, in order. */
  env: readonly [KeyPairNames, ...KeyPairNames[]];
  /** Finishes the missing-credentials error, after the first pair's names. */
  envNote?: string;
  /** Where a local server listens, for the missing-endpoint error. */
  exampleEndpoint: string;
  /** The SigV4 region used when the caller passes none. */
  region: string;
  /** The notifications the server sends, if it sends any the SDK reads. */
  events?: EventCapability;
  /** Refuses the keys the server would store under another name. */
  refuse?: RefuseKey;
}

/**
 * Define an adapter for a self-hosted server that speaks the S3 API, over
 * either HTTP engine. Unlike a hosted provider's `s3Compatible()`, the endpoint
 * is always the caller's, and path-style addressing is the default, since
 * virtual-hosted buckets need DNS set up for them.
 */
export const s3Server = (
  config: S3ServerConfig
): ((opts: S3ServerOptions) => Adapter<S3Client | AwsClient>) => {
  const { events, label, name, refuse } = config;

  const open = (opts: S3ServerOptions): Adapter<S3Client | AwsClient> => {
    if (!opts.endpoint) {
      throw new FilesError(
        "Invalid",
        `${name} adapter: missing endpoint. Pass \`endpoint\` (e.g. ${config.exampleEndpoint}).`
      );
    }

    const { accessKeyId, secretAccessKey } = resolveKeyPair(opts, {
      adapter: name,
      env: config.env,
      ...(config.envNote && { note: config.envNote }),
    });

    const shared = {
      bucket: opts.bucket,
      ...(opts.defaultUrlExpiresIn !== undefined && {
        defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
      }),
      endpoint: opts.endpoint,
      forcePathStyle: opts.forcePathStyle ?? true,
      ...(opts.publicBaseUrl && { publicBaseUrl: opts.publicBaseUrl }),
      region: opts.region ?? config.region,
    };

    // The lightweight engine: aws4fetch-signed fetch, no @aws-sdk/* anywhere.
    if (resolveS3Engine(opts.client) === "fetch") {
      return s3FetchAdapter({
        ...shared,
        accessKeyId,
        ...(events && { events }),
        ...(opts.fetch && { fetch: opts.fetch }),
        name: `${name}-fetch`,
        providerLabel: `${label} error`,
        secretAccessKey,
      });
    }

    return lazyS3Adapter(
      {
        ...shared,
        credentials: { accessKeyId, secretAccessKey },
        defaultProviderMessage: `${label} error`,
      },
      name,
      events
    );
  };

  return refuse ? (opts) => guardKeys(open(opts), refuse) : open;
};
