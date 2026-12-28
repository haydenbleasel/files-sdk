import { isPromiseLike } from "./is.js";

const consumeHookOutcome = async (
  outcome: PromiseLike<unknown>
): Promise<void> => {
  try {
    await outcome;
  } catch {
    // Observability must not break the operation.
  }
};

/**
 * Invoke a hook without letting it affect the operation it observes: a thrown
 * error is swallowed, and the return value is ignored. Hooks are
 * fire-and-forget, `onProgress` included, and so are the `onError` reporters.
 */
export const emitHook = <Args extends unknown[]>(
  hook: ((...args: Args) => void) | undefined,
  ...args: Args
): void => {
  if (!hook) {
    return;
  }

  try {
    // Hooks are typed `void`, but an async observer returns a promise.
    const outcome: unknown = hook(...args);

    if (isPromiseLike(outcome)) {
      // Hooks are deliberately not awaited, but an async observer still needs
      // a rejection handler so it cannot escape after the provider settles.
      void consumeHookOutcome(outcome);
    }
  } catch {
    // Observability must not break the operation.
  }
};
