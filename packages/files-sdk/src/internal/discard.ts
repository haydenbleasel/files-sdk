import type { OperationOptions } from "../index.js";

/**
 * Marks a delete whose bytes nobody may get back. The gateway uses it for an
 * upload it rejected: `softDelete()` and `versioning()` would otherwise keep a
 * copy, which the client could restore through their own verbs.
 *
 * A registry symbol, so it holds across the bundles the gateway and the plugins
 * ship in, and an own property, so spreading the options keeps it. A client
 * can't set it: JSON has no symbols.
 */
const DISCARD: unique symbol = Symbol.for("files-sdk.discard");

/** `options`, marked so that the plugins keep no copy of what is deleted. */
export const discardOptions = (options: OperationOptions): OperationOptions => {
  const marked: OperationOptions & { [DISCARD]: true } = {
    ...options,
    [DISCARD]: true,
  };

  return marked;
};

/** Whether a delete is marked by {@link discardOptions}. */
export const isDiscard = (options: OperationOptions | undefined): boolean =>
  options !== undefined && DISCARD in options;
