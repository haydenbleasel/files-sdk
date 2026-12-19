import { FilesError } from "../errors.js";
import { clientErrorMessage } from "../router-core/envelope.js";

/** Model-facing errors keep the SDK code and actionable refusals. Provider
 * diagnostics, stack traces and nested causes stay with the host. */
export const toolError = (cause: unknown): FilesError => {
  const error = FilesError.wrap(cause);

  return new FilesError(error.code, clientErrorMessage(error), undefined, {
    aborted: error.aborted,
    applied: error.applied,
    permanent: error.permanent,
    timedOut: error.timedOut,
  });
};
