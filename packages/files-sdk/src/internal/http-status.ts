import type { ProviderFilesErrorCode } from "./errors.js";

/**
 * Map a standard HTTP status code to its {@link ProviderFilesErrorCode} bucket:
 * `404` -> `NotFound`, `401`/`403` -> `Unauthorized`, `409`/`412` -> `Conflict`,
 * and anything else -> `Provider`.
 */
export const classifyHttpStatus = (
  status: number | undefined
): ProviderFilesErrorCode => {
  if (status === undefined) {
    return "Provider";
  }

  switch (status) {
    case 404: {
      return "NotFound";
    }

    case 401:
    case 403: {
      return "Unauthorized";
    }

    case 409:
    case 412: {
      return "Conflict";
    }

    default: {
      return "Provider";
    }
  }
};
