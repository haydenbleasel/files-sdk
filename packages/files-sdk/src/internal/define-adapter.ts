import type { Adapter, OperationOptions } from "../index.js";
import { FilesError } from "./errors.js";
import { isObject } from "./is.js";
import { abortError } from "./retry.js";

type ErrorMapper = (cause: unknown) => FilesError;

/** An adapter as its author writes it: `exists()` may be left out. */
export type AdapterDefinition<Defined extends Adapter<unknown>> = Omit<
  Defined,
  "exists"
> &
  Partial<Pick<Defined, "exists">>;

/** The `signal` of a call, whose options are always its last argument. */
const signalOf = <Option>(options: Option): AbortSignal | undefined =>
  isObject(options) &&
  "signal" in options &&
  options.signal instanceof AbortSignal
    ? options.signal
    : undefined;

/**
 * Finish an adapter: what every one has to do around its provider calls, so
 * that a method is only those calls.
 *
 * - Anything a method throws is passed through `mapError`, except a
 *   `FilesError`, which is already the answer.
 * - A failure after the call's `signal` aborted is reported as the abort,
 *   however the client words a cancelled request.
 * - A `NotFound` from `exists()` is `false`. Left out, `exists()` is a `head()`;
 *   write one only where the provider has a cheaper probe.
 *
 * An error that isn't thrown by the method itself is out of reach: map those a
 * `deleteMany` reports per key, a resumable driver's, and a stream's.
 *
 * It changes and returns the object it is given. Adapters are plain objects
 * that wrappers spread (`{ ...inner, name }`), and a copy made here would read
 * a lazy `raw` getter once and freeze it.
 */
export const defineAdapter = <Defined extends Adapter<unknown>>(
  mapError: ErrorMapper,
  definition: AdapterDefinition<Defined>
): Defined => {
  const wrap =
    <Args extends unknown[], Result>(
      method: (...args: Args) => Promise<Result>
    ) =>
    async (...args: Args): Promise<Result> => {
      try {
        return await method(...args);
      } catch (error) {
        const signal = signalOf(args.at(-1));

        if (signal?.aborted) {
          throw abortError(signal.reason);
        }

        throw error instanceof FilesError ? error : mapError(error);
      }
    };

  // SAFETY: `Defined` extends `Adapter`, and `exists`, the one member a
  // definition may lack, is set below before anyone sees the object.
  const adapter = definition as Adapter<unknown>;
  // Bound, because a method may call its siblings through `this`.
  const { deleteMany, exists, move } = adapter;

  adapter.head = wrap(adapter.head.bind(adapter));

  const probe = wrap(
    exists?.bind(adapter) ??
      (async (key: string, options?: OperationOptions) => {
        await adapter.head(key, options);

        return true;
      })
  );

  adapter.exists = async (key, options) => {
    try {
      return await probe(key, options);
    } catch (error) {
      if (error instanceof FilesError && error.code === "NotFound") {
        return false;
      }

      throw error;
    }
  };

  adapter.copy = wrap(adapter.copy.bind(adapter));
  adapter.delete = wrap(adapter.delete.bind(adapter));
  adapter.download = wrap(adapter.download.bind(adapter));
  adapter.list = wrap(adapter.list.bind(adapter));
  adapter.signedUploadUrl = wrap(adapter.signedUploadUrl.bind(adapter));
  adapter.upload = wrap(adapter.upload.bind(adapter));
  adapter.url = wrap(adapter.url.bind(adapter));

  if (deleteMany) {
    adapter.deleteMany = wrap(deleteMany.bind(adapter));
  }

  if (move) {
    adapter.move = wrap(move.bind(adapter));
  }

  // SAFETY: `exists` is set, so this is now a whole `Defined`.
  return adapter as Defined;
};
