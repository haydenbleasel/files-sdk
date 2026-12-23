import type { Adapter } from "../index.js";
import { FilesError } from "./errors.js";

/** The error for a key the store would file under another name, if it would. */
export type RefuseKey = (key: string) => FilesError | undefined;

type DeleteMany = NonNullable<Adapter["deleteMany"]>;

/**
 * Keep refused keys out of a batch delete, reporting each as its own error, as
 * a store does for a key it won't delete. With `stopOnError` nothing after the
 * first refused key is sent.
 */
export const refuseInBulk =
  (deleteMany: DeleteMany, refuse: RefuseKey): DeleteMany =>
  async (keys, options) => {
    const refusals = keys.flatMap((key) => {
      const error = refuse(key);

      return error ? [{ error, key }] : [];
    });

    const [first] = refusals;

    if (!first) {
      return await deleteMany(keys, options);
    }

    if (options?.stopOnError) {
      const before = await deleteMany(
        keys.slice(0, keys.indexOf(first.key)),
        options
      );

      return before.errors?.length ? before : { ...before, errors: [first] };
    }

    const refused = new Set(refusals.map(({ key }) => key));

    const { errors = [], ...sent } = await deleteMany(
      keys.filter((key) => !refused.has(key)),
      options
    );

    return { ...sent, errors: [...errors, ...refusals] };
  };

/**
 * Make every call that names a key throw what `refuse` returns for it, before
 * any request. For a store that rewrites some keys instead of rejecting them:
 * sent as they are, a delete or an overwrite would hit a different object.
 *
 * The adapter's methods are replaced in place, since spreading a lazy adapter
 * would freeze its `raw` getter.
 */
export const guardKeys = <Guarded extends Adapter<unknown>>(
  adapter: Guarded,
  refuse: RefuseKey
): Guarded => {
  const check = (...keys: string[]): void => {
    for (const key of keys) {
      const error = refuse(key);

      if (error) {
        throw error;
      }
    }
  };

  const guard =
    <Rest extends unknown[], Result>(
      method: (key: string, ...rest: Rest) => Promise<Result>
    ) =>
    async (key: string, ...rest: Rest): Promise<Result> => {
      check(key);

      return await method(key, ...rest);
    };

  const { copy, deleteMany, resumableUpload } = adapter;

  adapter.copy = async (from, to, options) => {
    check(from, to);
    await copy(from, to, options);
  };

  adapter.delete = guard(adapter.delete);
  adapter.download = guard(adapter.download);
  adapter.exists = guard(adapter.exists);
  adapter.head = guard(adapter.head);
  adapter.signedUploadUrl = guard(adapter.signedUploadUrl);
  adapter.upload = guard(adapter.upload);
  adapter.url = guard(adapter.url);

  if (deleteMany) {
    adapter.deleteMany = refuseInBulk(deleteMany, refuse);
  }

  if (resumableUpload) {
    adapter.resumableUpload = (key, options) => {
      check(key);

      return resumableUpload(key, options);
    };
  }

  return adapter;
};

/** The usual refusal: `reason` says what the store would do with the key. */
export const refusedKey = (
  name: string,
  key: string,
  reason: string
): FilesError =>
  new FilesError(
    "Invalid",
    `${name}: key ${JSON.stringify(key)} ${reason} Rename the key.`
  );
