import type { S3Client } from "@aws-sdk/client-s3";

import type { Adapter } from "../index.js";
import { s3 } from "../s3/index.js";
import { FilesError } from "./errors.js";
import type { EventCapability } from "./events.js";
import { isFunction } from "./is.js";
import { resolveKeyPair } from "./key-pair.js";
import type { KeyPairNames } from "./key-pair.js";

/**
 * The options every plain S3-compatible adapter takes. Each one declares its
 * own interface, with docs that name the provider's regions, hosts and env
 * vars; this is the shape they share.
 */
export interface S3CompatibleOptions {
  accessKeyId?: string;
  bucket: string;
  defaultUrlExpiresIn?: number;
  endpoint?: string;
  forcePathStyle?: boolean;
  publicBaseUrl?: string;
  region?: string;
  secretAccessKey?: string;
}

export interface S3CompatibleConfig<Options extends S3CompatibleOptions> {
  /** Adapter name: the subpath slug. */
  name: string;
  /** Replaces "S3" in the fallback message of a `Provider` error. */
  label: string;
  /** Env vars the key pair falls back to. */
  env: KeyPairNames;
  /**
   * The endpoint used when the caller passes none. Leave it out only for a
   * provider whose `endpoint` is listed in `required`.
   */
  endpoint?: string | ((opts: Options) => string);
  /** The SigV4 region used when the caller passes none. */
  region?: string;
  /** Path-style addressing when the caller doesn't choose. */
  forcePathStyle?: boolean;
  /**
   * Options without a default, checked in this order. The value finishes the
   * error for a missing one, and says what to pass.
   */
  required?: Partial<Record<Extract<keyof Options, string>, string>>;
  /** The notifications the provider sends, if it sends any. */
  events?: EventCapability;
}

/**
 * Define an adapter for a provider that speaks the S3 API: `s3()` with the
 * provider's endpoint, env vars and error label. An adapter that needs more
 * than this config can spread the result and override a method.
 */
export const s3Compatible =
  <Options extends S3CompatibleOptions>(
    config: S3CompatibleConfig<Options>
  ): ((opts: Options) => Adapter<S3Client>) =>
  (opts) => {
    const { events, label, name } = config;
    const given = new Map<string, unknown>(Object.entries(opts));

    for (const [option, hint] of Object.entries(config.required ?? {})) {
      if (!given.get(option)) {
        throw new FilesError(
          "Invalid",
          `${name} adapter: missing ${option}. ${hint}`
        );
      }
    }

    const credentials = resolveKeyPair(opts, {
      adapter: name,
      env: [config.env],
    });

    const endpoint =
      opts.endpoint ||
      (isFunction(config.endpoint) ? config.endpoint(opts) : config.endpoint);

    const region = opts.region ?? config.region;
    const forcePathStyle = opts.forcePathStyle ?? config.forcePathStyle;

    const inner = s3({
      bucket: opts.bucket,
      credentials,
      defaultProviderMessage: `${label} error`,
      ...(opts.defaultUrlExpiresIn !== undefined && {
        defaultUrlExpiresIn: opts.defaultUrlExpiresIn,
      }),
      ...(endpoint && { endpoint }),
      ...(forcePathStyle !== undefined && { forcePathStyle }),
      ...(opts.publicBaseUrl && { publicBaseUrl: opts.publicBaseUrl }),
      ...(region !== undefined && { region }),
    });

    return {
      ...inner,
      ...(events && { capabilities: { ...inner.capabilities, events } }),
      name,
    };
  };
