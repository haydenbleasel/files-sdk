import type { FileInfo } from "../index.js";

const RADIX = 10;

/**
 * `metadata` without the fields a plugin stashed there under `prefix`, or
 * `undefined` when nothing remains.
 */
export const stripInternalMeta = (
  metadata: Record<string, string>,
  prefix: string
): Record<string, string> | undefined => {
  const out: Record<string, string> = {};

  for (const [key, value] of Object.entries(metadata)) {
    if (!key.startsWith(prefix)) {
      out[key] = value;
    }
  }

  return Object.keys(out).length > 0 ? out : undefined;
};

/**
 * An object a plugin wrote, as the caller knows it: the size recorded in the
 * plugin's `<prefix>size` field rather than the stored one, and none of the
 * plugin's own metadata.
 */
export const logicalInfo = (
  { contentType, etag, key, lastModified, metadata = {}, size }: FileInfo,
  prefix: string
): FileInfo => {
  const recorded = Number.parseInt(metadata[`${prefix}size`] ?? "", RADIX);

  return {
    contentType,
    etag,
    key,
    lastModified,
    metadata: stripInternalMeta(metadata, prefix),
    size: Number.isNaN(recorded) ? size : recorded,
  };
};
