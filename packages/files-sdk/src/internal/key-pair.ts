import { readEnv } from "./env.js";
import { FilesError } from "./errors.js";

/** The env vars that hold an access key ID and its secret, in that order. */
export type KeyPairNames = readonly [
  accessKeyId: string,
  secretAccessKey: string,
];

export interface KeyPair {
  accessKeyId: string;
  secretAccessKey: string;
}

interface KeyPairConfig {
  /** Adapter name, for error messages. */
  adapter: string;
  /** Env vars to fall back to. Each half takes the first name that is set. */
  env: readonly [KeyPairNames, ...KeyPairNames[]];
  /** Appended to the "missing credentials" hint, before the full stop. */
  note?: string;
}

const firstSet = (names: readonly string[]): string | undefined => {
  for (const name of names) {
    const value = readEnv(name);

    if (value !== undefined) {
      return value;
    }
  }
};

/**
 * Resolve an S3-style key pair from options, then env vars.
 *
 * Each half falls back on its own, so a key ID in code with only the secret in
 * the environment works. What it refuses is a half that the environment holds a
 * different value for: the env vars are then another pair, and completing this
 * one from them would sign with a secret that doesn't match its key.
 */
export const resolveKeyPair = (
  opts: Partial<KeyPair>,
  { adapter, env, note = "" }: KeyPairConfig
): KeyPair => {
  const envKey = firstSet(env.map(([name]) => name));
  const envSecret = firstSet(env.map(([, name]) => name));
  const accessKeyId = opts.accessKeyId ?? envKey;
  const secretAccessKey = opts.secretAccessKey ?? envSecret;
  const [[keyName, secretName]] = env;

  if (!(accessKeyId && secretAccessKey)) {
    throw new FilesError(
      "Invalid",
      `${adapter} adapter: missing credentials. Pass \`accessKeyId\` + \`secretAccessKey\` or set ${keyName} + ${secretName}${note}.`
    );
  }

  const isWhole =
    (opts.accessKeyId === undefined) === (opts.secretAccessKey === undefined);

  const isEnvPair =
    (envKey || accessKeyId) === accessKeyId &&
    (envSecret || secretAccessKey) === secretAccessKey;

  if (!(isWhole || isEnvPair)) {
    const [passed, missing] = opts.accessKeyId
      ? ["accessKeyId", "secretAccessKey"]
      : ["secretAccessKey", "accessKeyId"];

    throw new FilesError(
      "Invalid",
      `${adapter} adapter: \`${passed}\` was passed without \`${missing}\`, and the environment's key pair is a different one. Pass both, or neither to use the environment's.`
    );
  }

  return { accessKeyId, secretAccessKey };
};
