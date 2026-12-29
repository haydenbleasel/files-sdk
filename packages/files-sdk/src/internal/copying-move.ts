import type { Adapter } from "../index.js";

const SAME_FILE = Symbol.for("files-sdk.sameFile");

type SameFile = (from: string, to: string) => boolean;

type Move = NonNullable<Adapter["move"]> & { [SAME_FILE]?: SameFile };

/**
 * Note that an adapter's `move()` is no native rename: it copies and then
 * deletes, and is there only to do nothing when `sameFile` says both keys name
 * one file. For any other pair, `Files` runs the two steps itself, and a retry
 * repeats only the one that failed.
 *
 * The note is on the method, so a wrapper that spreads the adapter keeps it
 * and one with a `move()` of its own doesn't.
 */
export const noteCopyingMove = <Moving extends Adapter<unknown>>(
  adapter: Moving,
  sameFile: SameFile
): Moving => {
  if (adapter.move) {
    Object.defineProperty(adapter.move, SAME_FILE, { value: sameFile });
  }

  return adapter;
};

/** Whether moving `from` to `to` with `move` would copy and then delete. */
export const copiesToMove = (move: Move, from: string, to: string): boolean =>
  move[SAME_FILE]?.(from, to) === false;
