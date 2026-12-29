import { isConditionalOperation, rejectConditional } from "../index.js";
import type {
  FileInfo,
  Files,
  FilesOperation,
  FilesPlugin,
  ListOptions,
  ListResult,
  OperationOptions,
  OperationResult,
  PluginNext,
} from "../index.js";
import { callControls } from "../internal/call-controls.js";
import { isDiscard } from "../internal/discard.js";
import { FilesError } from "../internal/errors.js";
import { reserveKeyPrefix } from "../internal/files-router/reserved.js";
import { normalizeDir, resolvesUnder } from "../internal/key-prefix.js";

/**
 * A saved snapshot of a key, as returned by {@link VersioningApi.versions}.
 * Pass {@link FileVersion.versionId} back to {@link VersioningApi.restoreVersion} to
 * roll a key back to this point.
 */
export interface FileVersion {
  /**
   * Opaque id for this version, ordered by when the snapshot was taken; hand
   * it to `restoreVersion()`.
   */
  versionId: string;
  /** The underlying storage key this snapshot lives at, under the version prefix. */
  key: string;
  /** Byte length of the snapshot (the logical size, after inner plugins). */
  size: number;
  /**
   * When the snapshotted object was last modified (ms epoch), parsed from the
   * id. Versions are ordered by when they were *snapshotted*, not by this: a
   * native move (fs, memory, FTP, SFTP) carries the source's older time onto
   * the key, so it isn't necessarily in order.
   */
  lastModified: number;
  /** The snapshot's ETag, when the adapter reports one. */
  etag?: string;
}

/**
 * The methods {@link versioning} grafts onto a {@link Files} instance. A `type`
 * rather than an `interface` so it satisfies the `Record<string, unknown>`
 * constraint on {@link FilesPlugin}'s extension parameter — an interface has no
 * implicit index signature and wouldn't be assignable.
 */
// oxlint-disable-next-line typescript/consistent-type-definitions -- must be a type alias for the Record<string, unknown> constraint above.
export type VersioningApi = {
  /**
   * List the saved versions of `key`, **newest first**. Each entry's
   * `versionId` can be passed to {@link VersioningApi.restoreVersion}. Returns an empty
   * array when the key has no history.
   */
  versions: (key: string) => Promise<FileVersion[]>;
  /**
   * Roll `key` back to a prior version — the newest one when `versionId` is
   * omitted (an undo of the last change). The current bytes are snapshotted
   * first, so a restore is itself reversible; with a `limit`, the oldest
   * versions are pruned only after the restore lands, so restoring the oldest
   * kept version always works. Resolves to the restored key's {@link FileInfo}
   * (via `head`). Throws when the key has no versions, or the given
   * `versionId` doesn't exist.
   */
  restoreVersion: (key: string, versionId?: string) => Promise<FileInfo>;
};

export interface VersioningOptions {
  /**
   * Where snapshots are stored, as a key prefix. Defaults to `".versions"`.
   * Versions of `photos/a.jpg` live at `".versions/photos/a.jpg/<id>"`. Objects
   * under this prefix are hidden from `list()` (unless you list within it) and
   * are never themselves versioned. Don't store your own data under it.
   */
  prefix?: string;
  /**
   * Cap the number of versions kept per key. After each write that took a
   * snapshot lands, the oldest versions beyond this many are pruned (a write
   * that fails prunes nothing, so history may briefly exceed the cap until the
   * next successful write). Omit to keep every version (history grows
   * unbounded). Must be a positive integer.
   */
  limit?: number;
  /**
   * Key prefixes that are never snapshotted, in addition to the version prefix
   * itself. Writes and deletes under these pass through un-versioned. Use it to
   * keep another plugin's housekeeping out of the history — most usefully
   * `softDelete()`'s trash, so a `purge()` really frees the bytes instead of
   * versioning them: `versioning({ ignore: [".trash"] })`.
   */
  ignore?: string[];
}

const isNotFound = (cause: unknown): boolean =>
  cause instanceof FilesError && cause.code === "NotFound";

/** Pad ms-epoch times to a fixed width so version ids sort chronologically. */
const TIME_WIDTH = 16;

/** Cap the etag portion of a version id; full content etags are far shorter. */
const ETAG_WIDTH = 32;
const RADIX = 10;

/** Zero-pad a ms-epoch time so a lexical sort is chronological. */
const padTime = (ms: number): string => ms.toString().padStart(TIME_WIDTH, "0");

/**
 * A time-ordered, content-unique id for a snapshot: `<taken>-<modified>-<etag>`
 * — when the snapshot was taken, the snapshotted object's last-modified time
 * (falling back to the snapshot time), and a slug of its ETag (`x` when there
 * is none), which changes with the content.
 *
 * The order comes from the snapshot time, not the object's: a native move (fs,
 * memory, FTP, SFTP) carries the source's older last-modified time onto the
 * destination, so ordering by it could restore or prune the wrong version.
 * Ids written by earlier releases (`<modified>-<etag>`) still parse, and sort
 * before every newer id: their leading time predates the upgrade.
 */
const versionId = (file: FileInfo, takenAt: number): string => {
  const tag =
    (file.etag ?? "").replaceAll(/[^a-zA-Z0-9]/gu, "").slice(0, ETAG_WIDTH) ||
    "x";

  return `${padTime(takenAt)}-${padTime(file.lastModified ?? takenAt)}-${tag}`;
};

/**
 * The version id of a key listed under its own version directory, or
 * `undefined` when the listed key belongs to a nested key. Version dirs nest —
 * `a`'s dir is a prefix of `a/b`'s — so a listing of `.versions/a/` also
 * returns `.versions/a/b/<id>`. A snapshot of `key` itself is exactly
 * `dir + <id>` with no further slashes; anything deeper belongs to a nested
 * key and must not be counted, restored, or pruned as a version of `key`.
 */
const ownVersionId = (listedKey: string, dir: string): string | undefined => {
  const id = listedKey.slice(dir.length);

  return id.includes("/") ? undefined : id;
};

/**
 * Whether `key` is `dir` itself or lives anywhere beneath it. The spelling
 * must match exactly — on a case-sensitive store `.VERSIONS/x` is a live key
 * of its own, which still deserves its snapshots — and the key must *stay*
 * inside once resolved, so `.versions/../notes.txt` (which a filesystem
 * resolves to `notes.txt`) can't skip the snapshot of a live file.
 */
const under = (key: string, dir: string): boolean =>
  (key === dir || key.startsWith(`${dir}/`)) && resolvesUnder(key, dir);

/**
 * Whether a caller-supplied version id could address anything but one of the
 * key's own snapshots: a separator (`/`, or `\` on a Windows filesystem)
 * reaches into a nested key's — or another tenant's — version dir, a dot
 * segment climbs out of it, an empty id names the dir itself, and a NUL byte
 * truncates the path on some backends. The `files-sdk/api` gateway refuses
 * the same ids before they reach the plugin.
 */
const isUnsafeVersionId = (id: string): boolean =>
  id === "" ||
  id === "." ||
  id.includes("..") ||
  id.includes("\0") ||
  /[/\\]/u.test(id);

/**
 * Recover the source object's last-modified time from a {@link versionId}: the
 * second field of a `<taken>-<modified>-<etag>` id, or the first of an older
 * `<modified>-<etag>` one.
 */
const timeOf = (id: string): number => {
  const fields = id.split("-");
  const digits = (fields.length > 2 ? fields[1] : fields[0]) ?? "";
  const parsed = Number.parseInt(digits, RADIX);

  return Number.isNaN(parsed) ? 0 : parsed;
};

/**
 * What a {@link versionId} says about the object it was taken of: everything
 * after the snapshot time. `undefined` without an ETag, since the time alone
 * can't tell two objects apart.
 */
const sourceOf = (id: string): string | undefined => {
  const [modified, tag] = id.split("-").slice(-2);

  return tag === "x" ? undefined : `${modified}-${tag}`;
};

/**
 * The version ids to prune, given a key's whole history and how many to drop.
 * A write that fails leaves its snapshot behind, so the next one takes another
 * of the same object. Those repeats go first: they'd otherwise push out
 * versions that exist nowhere else.
 */
const excessOf = (ids: readonly string[], count: number): string[] => {
  // Version ids sort by snapshot time, so the oldest come first.
  const sorted = ids.toSorted();
  const repeats: string[] = [];
  const distinct: string[] = [];

  for (const [index, id] of sorted.entries()) {
    const newer = sorted[index + 1];
    const source = sourceOf(id);

    const repeated =
      newer !== undefined && source !== undefined && source === sourceOf(newer);

    (repeated ? repeats : distinct).push(id);
  }

  return [...repeats, ...distinct].slice(0, count);
};

/**
 * Snapshot the prior bytes of any object before an overwrite or delete, and add
 * `versions()` / `restoreVersion()` so you can roll a key back. Before an `upload`,
 * `delete`, or the destination of a `copy` / `move` clobbers an existing object,
 * the plugin server-side-copies it to a time-stamped key under a version prefix
 * (`.versions/` by default); the live object is untouched.
 *
 * Snapshots are plain object copies, so it's **body-transparent** — unlike
 * `encryption()` / `compression()` it never buffers, transforms, or reads the
 * body, which leaves streaming, range downloads, `url()`, and `signedUploadUrl()`
 * all working normally. It composes with the transforming plugins by copying
 * whatever they stored (a version of an encrypted object stays encrypted and
 * still restores cleanly), so place it **first** (outermost):
 * `plugins: [versioning(), compression(), encryption(key)]`.
 *
 * This is the first plugin to use `extend`, so reach for {@link createFiles} to
 * surface `files.versions()` / `files.restoreVersion()` on the type.
 *
 * Trade-offs, by design:
 * - **A `head` + `copy` per overwrite/delete.** Snapshotting costs two extra
 *   adapter round-trips on writes that hit an existing object; first writes
 *   (nothing to snapshot) cost only the `head`.
 * - **Direct presigned writes bypass it.** A client `PUT` to a `signedUploadUrl`
 *   never runs the plugin, so no snapshot is taken; write through the instance
 *   to version. (It's a safety net, not a security control, so it doesn't fail
 *   closed the way `validation()` does.)
 * - **`move` snapshots only its destination.** A rename relocates the bytes
 *   rather than destroying them, so the source isn't snapshotted.
 * - **Uploads the gateway rejects aren't snapshotted** when it deletes them, so
 *   a client can't restore them.
 * - **History is unbounded** unless you set `limit`.
 * - **Ordered by the app's clock.** Versions sort by when each snapshot was
 *   taken, per the clock of the process that took it, so instances writing
 *   the same key need reasonably synchronized clocks. A `copy` or `move` of a
 *   key onto itself changes nothing and takes no snapshot.
 * - **Pairs with `softDelete()`, versioning outermost.** Place it before the
 *   trash plugin so deletes are snapshotted, and pass the trash prefix as
 *   `ignore` so a `purge()` isn't itself versioned:
 *   `plugins: [versioning({ ignore: [".trash"] }), softDelete()]`. With a
 *   `limit`, the versions it prunes are deleted through the trash plugin too,
 *   so they sit in the trash (and show in `trashed()`) until you `purge()`.
 *
 * @param options optional `{ prefix, limit, ignore }` — where snapshots live,
 *   how many to keep per key, and which prefixes to leave un-versioned.
 * @example
 * ```ts
 * import { createFiles } from "files-sdk";
 * import { s3 } from "files-sdk/s3";
 * import { versioning } from "files-sdk/versioning";
 *
 * const files = createFiles({
 *   adapter: s3({ bucket: "uploads" }),
 *   plugins: [versioning({ limit: 10 })],
 * });
 *
 * await files.upload("notes.txt", "v1");
 * await files.upload("notes.txt", "v2"); // "v1" snapshotted first
 *
 * const [previous] = await files.versions("notes.txt");
 * await files.restoreVersion("notes.txt", previous.versionId); // back to "v1"
 * ```
 */
export const versioning = (
  options: VersioningOptions = {}
): FilesPlugin<VersioningApi> => {
  const versionDir = normalizeDir("versioning", options.prefix ?? ".versions");

  const ignoreDirs = (options.ignore ?? []).map((dir) =>
    normalizeDir("versioning", dir)
  );

  const { limit } = options;

  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new FilesError(
      "Invalid",
      `versioning: limit must be a positive integer, received ${limit}`
    );
  }

  const versionsDirFor = (key: string): string => `${versionDir}/${key}/`;

  /**
   * The snapshot clock: wall time, but strictly increasing across this
   * instance, so snapshots taken within the same millisecond still order by
   * when they were taken.
   */
  let lastTakenAt = 0;

  const takenAt = (): number => {
    lastTakenAt = Math.max(Date.now(), lastTakenAt + 1);

    return lastTakenAt;
  };

  /**
   * Whether a key lives in the version store — those are never re-versioned —
   * or under an `ignore` prefix, which the caller has asked to leave alone.
   */
  const isUnversioned = (key: string): boolean =>
    under(key, versionDir) || ignoreDirs.some((dir) => under(key, dir));

  /** Drop the oldest versions of `key` beyond `max`, after a fresh snapshot. */
  const prune = async (
    key: string,
    next: PluginNext,
    max: number,
    controls: OperationOptions
  ): Promise<void> => {
    const dir = versionsDirFor(key);
    // Paginate to exhaustion (like versions() does) — a single page would
    // under-count once the history exceeds one provider page, leaving the
    // configured limit unenforced.
    const own: string[] = [];
    let cursor: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop -- pagination: each page's cursor comes from the previous response.
      const page = await next({
        kind: "list",
        options: {
          ...controls,
          prefix: dir,
          ...(cursor !== undefined && { cursor }),
        },
      });

      for (const file of page.items) {
        const id = ownVersionId(file.key, dir);

        if (id !== undefined) {
          own.push(id);
        }
      }

      ({ cursor } = page);
    } while (cursor !== undefined);

    if (own.length <= max) {
      return;
    }

    for (const id of excessOf(own, own.length - max)) {
      // oxlint-disable-next-line eslint/no-await-in-loop, react-doctor/async-await-in-loop -- prune oldest-first sequentially; stops at the first delete failure.
      await next({ key: `${dir}${id}`, kind: "delete", options: controls });
    }
  };

  /**
   * Copy the current bytes of `key` (if any) to a fresh version key. Runs via
   * `next`, so the snapshot ops stay on the inner chain — they never re-enter
   * this plugin, which is what keeps `restoreVersion`'s copy from recursing. Resolves
   * to whether a snapshot was taken, so the caller knows to enforce `limit`.
   */
  const snapshot = async (
    key: string,
    next: PluginNext,
    controls: OperationOptions,
    again = false
  ): Promise<boolean> => {
    if (isUnversioned(key)) {
      return false;
    }

    let current: FileInfo;

    try {
      current = await next({ key, kind: "head", options: controls });
    } catch (error) {
      // Nothing there yet — a first write or a restore onto a deleted key.
      if (isNotFound(error)) {
        return false;
      }

      throw error;
    }

    try {
      await next({
        from: key,
        kind: "copy",
        options: controls,
        to: `${versionsDirFor(key)}${versionId(current, takenAt())}`,
      });
    } catch (error) {
      // Another call can delete, move or replace the object between the head
      // and the copy, so look once more. A second `NotFound` for a live object
      // isn't that (FTP can answer a refused copy with it), and the object
      // must not be overwritten without its version.
      if (isNotFound(error) && !again) {
        return snapshot(key, next, controls, true);
      }

      throw error;
    }

    return true;
  };

  /** Enforce `limit` on `key`'s history once a fresh snapshot has been taken. */
  const enforceLimit = async (
    key: string,
    next: PluginNext,
    taken: boolean,
    controls: OperationOptions
  ): Promise<void> => {
    if (taken && limit !== undefined) {
      await prune(key, next, limit, controls);
    }
  };

  /**
   * Hide version objects from listings, so snapshots don't pollute `list()` —
   * unless the caller is explicitly listing within the version prefix (which is
   * how `versions()` reads them). Filtering keeps the page's `cursor`, so
   * pagination still resumes correctly; pages may just come back shorter.
   */
  const hideVersions = (
    result: ListResult,
    listOptions: ListOptions | undefined
  ): ListResult => {
    const requested = listOptions?.prefix;

    if (
      requested !== undefined &&
      (requested === versionDir || requested.startsWith(`${versionDir}/`))
    ) {
      return result;
    }

    const marker = `${versionDir}/`;
    const items = result.items.filter((file) => !file.key.startsWith(marker));

    const prefixes = result.prefixes?.filter(
      (entry) => !entry.startsWith(marker)
    );

    if (
      items.length === result.items.length &&
      (prefixes?.length ?? 0) === (result.prefixes?.length ?? 0)
    ) {
      return result;
    }

    return {
      items,
      ...(result.cursor !== undefined && { cursor: result.cursor }),
      ...(prefixes && prefixes.length > 0 && { prefixes }),
    };
  };

  const listVersions = async (
    files: Files,
    key: string
  ): Promise<FileVersion[]> => {
    const dir = versionsDirFor(key);
    const out: FileVersion[] = [];
    let cursor: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop -- pagination: each page's cursor comes from the previous response.
      const { cursor: nextCursor, items } = await files.list({
        prefix: dir,
        ...(cursor !== undefined && { cursor }),
      });

      for (const item of items) {
        const id = ownVersionId(item.key, dir);

        if (id === undefined) {
          continue;
        }

        out.push({
          key: item.key,
          lastModified: timeOf(id),
          size: item.size,
          versionId: id,
          ...(item.etag !== undefined && { etag: item.etag }),
        });
      }

      cursor = nextCursor;
    } while (cursor !== undefined);

    // Newest first: version ids sort chronologically, so reverse the order.
    return out.toSorted((a, b) => b.versionId.localeCompare(a.versionId));
  };

  const restore = async (
    files: Files,
    key: string,
    requested?: string
  ): Promise<FileInfo> => {
    let id = requested;

    if (id !== undefined && isUnsafeVersionId(id)) {
      // A separator would address into a nested key's version dir (a version
      // of "a/b" via restore("a", "b/<id>")), and `..\` climbs into another
      // key's on a Windows filesystem — never a version of `key` itself.
      // (Omit the id, rather than passing "", to restore the newest.)
      throw new FilesError(
        "Invalid",
        `versioning: invalid versionId ${JSON.stringify(id)} — version ids never contain "/", "\\", "..", or NUL, and are never empty or "."`
      );
    }

    if (id === undefined) {
      const all = await listVersions(files, key);
      const [newest] = all;

      if (!newest) {
        throw new FilesError(
          "NotFound",
          `versioning: no versions to restore for "${key}"`
        );
      }

      id = newest.versionId;
    }

    const versionKey = `${versionsDirFor(key)}${id}`;

    if (!(await files.exists(versionKey))) {
      throw new FilesError(
        "NotFound",
        `versioning: no version "${id}" for "${key}"`
      );
    }

    // Go through the public copy so the *current* bytes get snapshotted first
    // (the destination is `key`); the source is a version key, so it isn't.
    await files.copy(versionKey, key);

    return files.head(key);
  };

  // SAFETY: the engine folds `wrap` over the erased `FilesOperation` union and
  // re-narrows the result per call; every branch below resolves with the value
  // the matching verb's `next` produces (or a same-typed filtered listing), so
  // the non-generic function satisfies the generic `wrap` at each verb.
  const wrap = (async (
    op: FilesOperation,
    next: PluginNext
  ): Promise<OperationResult<FilesOperation>> => {
    if (isConditionalOperation(op) && op.kind !== "download") {
      rejectConditional(
        op,
        "versioning",
        "snapshot side effects cannot be coupled to the native compare-and-set"
      );
    }

    // The snapshot and prune are part of the caller's operation, so its
    // `signal` / `timeout` / `retries` must apply to them too.
    const controls = callControls(op.options);

    switch (op.kind) {
      case "upload":
      case "delete": {
        const taken =
          !isDiscard(op.options) && (await snapshot(op.key, next, controls));

        const result = await next(op);
        // Prune only once the write has landed: a failed write leaves the
        // live object in place, so evicting history for it would lose a
        // version for nothing (with a `limit`, repeated failures would push
        // out every real version in favour of copies of the current bytes).
        await enforceLimit(op.key, next, taken, controls);

        return result;
      }

      case "copy":
      case "move": {
        // Onto itself, nothing is clobbered: a move is a documented no-op and
        // a copy rewrites the same bytes. Snapshotting (and pruning) would
        // only churn history — with a `limit`, a no-op could evict a version.
        if (op.from === op.to) {
          return next(op);
        }

        const taken = await snapshot(op.to, next, controls);
        const result = await next(op);
        // Prune only once the copy has landed. When the source is one of the
        // destination's own versions (a `restore`), the fresh snapshot can push
        // that very version past `limit` — pruning first would delete it before
        // it's copied, failing the restore and losing the version for good.
        await enforceLimit(op.to, next, taken, controls);

        return result;
      }

      case "list": {
        return hideVersions(await next(op), op.options);
      }

      default: {
        return next(op);
      }
    }
  }) as NonNullable<FilesPlugin["wrap"]>;

  return {
    // Advertise what the wrap refuses: every conditional mutation is vetoed
    // (a snapshot can't be coupled to the native compare-and-set), so callers
    // branching on `files.capabilities` don't plan one. Exact reads still pass
    // through.
    capabilities: (caps) => ({
      ...caps,
      conditional: {
        ...caps.conditional,
        copy: {
          atomicSourceDestination: false,
          destinationCreate: false,
          destinationReplace: false,
          sourceEtag: false,
        },
        create: false,
        delete: false,
        replace: false,
      },
    }),
    // Provider events: snapshots under the version store are internal.
    event: (event) => (under(event.key, versionDir) ? null : event),
    extend: (files) => {
      // The snapshot store is plugin-private: `files-sdk/api` refuses client
      // keys inside it, so history is reachable only through `versions()` /
      // `restoreVersion()`.
      reserveKeyPrefix(files, "versioning", versionDir);

      return {
        restoreVersion: (key, requested) => restore(files, key, requested),
        versions: (key) => listVersions(files, key),
      };
    },
    name: "versioning",
    wrap,
  };
};
