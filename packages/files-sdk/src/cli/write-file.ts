import { randomUUID } from "node:crypto";
import { createWriteStream, lstatSync, rmSync } from "node:fs";
import {
  access,
  constants,
  copyFile,
  open,
  realpath,
  rename,
  rm,
} from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import type { StoredFile } from "../index.js";
import { toNodeReadable } from "../internal/node-stream.js";

const STOP_SIGNALS = ["SIGINT", "SIGTERM"] as const;

// Downloads still being written, so that Ctrl-C can delete them.
const partials = new Set<string>();

const removePartials = (signal: NodeJS.Signals): void => {
  for (const partial of partials) {
    rmSync(partial, { force: true });
  }

  // Listening for a signal keeps it from ending the process. The listener is
  // gone by now, so send it again.
  process.kill(process.pid, signal);
};

const trackPartial = (partial: string): void => {
  if (partials.size === 0) {
    for (const signal of STOP_SIGNALS) {
      process.once(signal, removePartials);
    }
  }

  partials.add(partial);
};

const untrackPartial = (partial: string): void => {
  partials.delete(partial);

  if (partials.size === 0) {
    for (const signal of STOP_SIGNALS) {
      process.off(signal, removePartials);
    }
  }
};

/**
 * Open `partial` as a file that can take the place of `target`, with the same
 * owner and mode. `undefined` when it can't: `target` is a directory, a device
 * or a pipe, it's read-only, or its folder doesn't take new files.
 */
const openPartial = async (
  partial: string,
  target: string
): Promise<FileHandle | undefined> => {
  let handle: FileHandle | undefined;

  try {
    const existing = lstatSync(target, { throwIfNoEntry: false });

    if (existing === undefined) {
      return await open(partial, "wx");
    }

    if (!existing.isFile()) {
      return undefined;
    }

    await access(target, constants.W_OK);
    handle = await open(partial, "wx", existing.mode);
    await handle.chown(existing.uid, existing.gid);
    await handle.chmod(existing.mode);

    return handle;
  } catch {
    await handle?.close();
    await rm(partial, { force: true });

    return undefined;
  }
};

/**
 * Write a downloaded body to the local path `dest`. A file already there is
 * replaced only once the whole body has arrived, so a download that fails half
 * way leaves it as it was.
 */
export const writeFile = async (
  file: StoredFile,
  dest: string
): Promise<void> => {
  // Renaming onto a symlink would replace the link rather than its target.
  const target = await realpath(dest).catch(() => dest);
  const partial = path.join(path.dirname(target), `.${randomUUID()}.tmp`);
  trackPartial(partial);

  try {
    const handle = await openPartial(partial, target);

    if (handle === undefined) {
      await pipeline(toNodeReadable(file.stream()), createWriteStream(dest));

      return;
    }

    try {
      await pipeline(toNodeReadable(file.stream()), handle.createWriteStream());
    } finally {
      // The stream may still be closing it, and Windows can't move or delete a
      // file that's open.
      await handle.close();
    }

    // A file that is itself a mount point (one file shared into a container)
    // can be written but not renamed onto.
    await rename(partial, target).catch(() => copyFile(partial, target));
  } finally {
    await rm(partial, { force: true });
    untrackPartial(partial);
  }
};
