import type { OperationOptions } from "../index.js";

/**
 * The cancellation and retry controls of a call, without its verb-specific
 * options. A plugin's own provider calls (a snapshot, a probe, an eviction)
 * belong to the caller's operation, so they must stop when it does, but they
 * must not inherit an upload's metadata or a download's range.
 */
export const callControls = (
  options: OperationOptions | undefined
): OperationOptions => ({
  ...(options?.retries !== undefined && { retries: options.retries }),
  ...(options?.signal !== undefined && { signal: options.signal }),
  ...(options?.timeout !== undefined && { timeout: options.timeout }),
});
