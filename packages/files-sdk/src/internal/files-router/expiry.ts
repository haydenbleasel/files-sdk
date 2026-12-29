/**
 * `base` seconds, held to each cap that is set: `authorize`'s `maxExpiresIn`,
 * and the adapter's for the kind of URL being signed.
 */
export const clampExpiry = (
  base: number,
  ...caps: (number | undefined)[]
): number => Math.min(base, ...caps.filter((cap) => cap !== undefined));
