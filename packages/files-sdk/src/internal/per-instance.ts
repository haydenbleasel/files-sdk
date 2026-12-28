// `wrap` isn't told which instance it runs for, so a plugin that needs its
// instance's settings (the `signal` and `timeout` for a second backend) keeps
// them in its closure. One plugin object installed on two instances, say one
// `Files` per request over a shared `plugins` array, would then serve the first
// with the second's settings. These plugins are created again per instance.

import type { FilesPlugin } from "../index.js";
import { isFunction } from "./is.js";

const PER_INSTANCE = Symbol.for("files-sdk.perInstance");

/**
 * Mark `plugin` to be created again with `create` on every instance it's
 * installed on. Not enumerable, so a customized copy (`{ ...plugin, wrap }`)
 * doesn't carry the mark and is installed as it is.
 */
export const perInstance = <P extends FilesPlugin>(
  plugin: P,
  create: () => P
): P => Object.defineProperty(plugin, PER_INSTANCE, { value: create });

/** The plugin object to install on one instance: `plugin`, or its own copy. */
export const forInstance = (plugin: FilesPlugin): FilesPlugin => {
  const create: unknown = Object.getOwnPropertyDescriptor(
    plugin,
    PER_INSTANCE
  )?.value;

  // SAFETY: only `perInstance` writes this symbol, with a function that
  // returns the same kind of plugin.
  return isFunction(create) ? (create as () => FilesPlugin)() : plugin;
};
