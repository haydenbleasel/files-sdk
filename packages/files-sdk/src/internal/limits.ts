import { FilesError } from "./errors.js";
import { isNumber } from "./is.js";

/**
 * Refuse a size, count or lifetime limit that can't be one. Every comparison
 * with `NaN` is false, so a limit read from a missing environment variable
 * (`Number(undefined)`) would otherwise switch the check off.
 */
export const assertLimits = (
  plugin: string,
  limits: Record<string, number | undefined>
): void => {
  for (const [name, limit] of Object.entries(limits)) {
    if (limit !== undefined && !(isNumber(limit) && limit >= 0)) {
      throw new FilesError(
        "Invalid",
        `${plugin}: ${name} must be a non-negative number, received ${String(limit)}`
      );
    }
  }
};
