# Bulk operations, move, listAll, transfer & sync

Acting on many objects, renaming, walking a whole bucket, and migrating or mirroring across providers.

## Bulk (array) forms

`upload`, `download`, `head`, and `exists` take a single key **or an array**; `delete` takes one key or many. The array form fans out with bounded concurrency (8 by default) and **does not throw on partial failure** — successes and failures come back separated, in input order.

```ts
const { results, errors } = await files.upload([
  { key: "a.txt", body: "alpha" },
  { key: "b.txt", body: "beta", contentType: "text/plain", multipart: true },
]);

const { existing, missing } = await files.exists(["a.txt", "b.txt", "c.txt"]);
const { results: metas } = await files.head(["a.txt", "b.txt"]);
const { results: downloaded } = await files.download(["a.txt", "b.txt"]);
const { results: deleted } = await files.delete(["a.txt", "b.txt"]);
```

| Method     | Array form returns                          |
| ---------- | ------------------------------------------- |
| `upload`   | `{ results: FileInfo[], errors? }`          |
| `download` | `{ results: StoredFile[], errors? }`        |
| `head`     | `{ results: FileInfo[], errors? }`          |
| `delete`   | `{ results: string[], errors? }` (the keys) |
| `exists`   | `{ existing, missing, errors? }`            |

Every form but `exists` returns the same `BulkResult` shape: successes in `results`, in supplied order. With `stopOnError: true` the items run one at a time, and a bulk `delete` skips the native batch so it behaves the same with or without plugins. Each `errors` entry is `{ key, error }` with a normalized `FilesError`; invalid keys (empty, null bytes) are reported there too, never thrown. `errors` is omitted entirely when every item succeeded.

### Options & semantics

- **`concurrency`** (default 8) — how many per-key ops run in parallel.
- **`stopOnError: true`** — bail at the first failure, returning results gathered so far plus that error. Runs **sequentially** (ignores `concurrency`).
- **No `signal` or `retries`** — bulk calls aren't retried (`onRetry` never fires) and don't take a per-call signal; re-drive failed keys from `errors[]` instead. Cancellation/retries are single-key concerns. A constructor `signal`/`timeout` still applies — per key in a fan-out, per slice of up to 1000 keys for a native batch delete, where the first slice that's cut off ends the delete (a slice that fails outright reports its own keys and the next one still goes out) — and the items it cuts off land in `errors[]`, the first slice's included. Only a native batch delete whose first slice fails outright rejects, like a single call.
- **Native batch delete:** `delete([...])` uses a provider's native bulk primitive where it has one (S3-family `DeleteObjects` chunked at 1000, Azure Blob Batch chunked at 256, Supabase chunked at 1000, UploadThing, the R2 Workers binding chunked at 1000; FTP/SFTP run the whole batch over one connection) and ignores `concurrency`; others fall back to bounded fan-out. The other four methods always fan out (no provider batch primitive).
- **Hooks:** one aggregated `onAction` per call (carries `keys` + the aggregated result; per-item failures live in `result.errors`, not `onError`).
- **`prefix`** is honored throughout — resolved on the way in, stripped on the way out.

```ts
const result = await files.upload(items, { concurrency: 16 });
if (result.errors) {
  for (const { key, error } of result.errors)
    logger.warn("upload failed", key, error.code);
}
```

## `move`

```ts
await files.move("uploads/tmp-abc.png", "avatars/user-123.png");
// FileHandle equivalents:
await files.file("avatars/user-123.png").moveFrom("uploads/tmp-abc.png");
```

Uses the adapter's native rename where one exists (`fs` renames in place atomically; FTP, SFTP, and WebDAV use the server's rename/`MOVE`, overwriting an existing destination like every other adapter — FTP servers that refuse to rename over a file, and SFTP generally, delete the destination first, so the key is briefly absent; Cloudinary uses server-side `rename`, keeping the same `asset_id` with no re-upload; the in-memory adapter re-keys the entry) and otherwise falls back to `copy` + `delete` — the same two-step every object store takes (none offer an atomic move). Moving a key onto itself is a no-op, so the fallback can't delete a file out of existence. **Throws on Convex** (immutable storage ids, no rename), where `copy` also throws. Fires the lifecycle hooks with a `"move"` action type (`from`/`to`).

## `listAll`

Walk every page as an async iterable — the SDK follows the cursor for you:

```ts
for await (const file of files.listAll({ prefix: "avatars/" })) {
  console.log(file.key, file.size);
}
```

`prefix` scopes the walk, `limit` sets the per-page size. Each page is a real `list` call, so retries, timeouts, and prefix scoping apply. (This is the engine `transfer` walks the source with.)

**Box, OneDrive, SharePoint, and Bunny Storage list one folder, never its subfolders.** `listAll`, `search`, `transfer`, `sync`, and `softDelete()`'s `trashed()` / whole-trash `purge()` all see only the folder `prefix` points into (the root folder without one), and report nothing about what they missed. Visit each folder with its own `prefix`. On the first three, `delimiter: "/"` finds them:

```ts
// Yields `prefix`, then every folder below it.
async function* folders(files: Files, prefix = ""): AsyncGenerator<string> {
  yield prefix;
  let cursor: string | undefined;
  do {
    const page = await files.list({ prefix, delimiter: "/", cursor });
    for (const folder of page.prefixes ?? []) yield* folders(files, folder);
    cursor = page.cursor;
  } while (cursor);
}

for await (const prefix of folders(from)) {
  await transfer(from, to, { prefix });
}
```

Bunny Storage has no `delimiter`: replace the `do` loop with `file.list(files.raw, "/" + encodedPrefix)` from `@bunny.net/storage-sdk`, and recurse into each entry whose `isDirectory` is true with `${prefix}${entry.objectName}/`.

## Folder listing (`delimiter`)

`list({ delimiter })` collapses keys at the boundary into S3-style common prefixes — the building block for a file-browser UI.

```ts
const { items, prefixes } = await files.list({
  prefix: "photos/",
  delimiter: "/",
});
// items    → direct files:    [ photos/cover.jpg, ... ]
// prefixes → subfolders:       [ "photos/2023/", "photos/2024/" ]   (full keys, trailing delimiter)
```

`ListResult.prefixes` is omitted when no delimiter is set or none are found; when the instance has a `prefix`, prefixes are scoped/stripped like item keys. **Supported** by object stores and folder-based providers (the latter only accept `"/"`); **throws** a `FilesError` on flat stores (UploadThing, Appwrite, PocketBase, Convex, Bunny Storage) — check `files.capabilities.delimiter`. A cursor is valid only for the exact `prefix` **and** `delimiter` it was produced with — hold both constant across a paginated sequence.

## `transfer` — cross-provider migration

`copy`/`move` live inside one adapter; a migration spans two. `transfer(source, dest, options?)` walks every object the `source` exposes and streams each one straight to the `dest`. Both arguments are full `Files` instances (not raw adapters), so each leg honors its own `prefix`, retries, timeouts, and hooks. Built entirely on public primitives (`listAll` + streaming `download` on the source, `exists` + `upload` on the dest) — no adapter implements anything new.

```ts
import { Files, transfer } from "files-sdk";
import { r2 } from "files-sdk/r2";
import { s3 } from "files-sdk/s3";

const from = new Files({ adapter: s3({ bucket: "old" }) });
const to = new Files({
  adapter: r2({ bucket: "new", accountId, accessKeyId, secretAccessKey }),
});

const { transferred, skipped, errors } = await transfer(from, to, {
  prefix: "uploads/", // only walk keys under this logical prefix
  transformKey: (key) => `archive/${key}`, // remap each key for the destination
  overwrite: false, // skip keys already at the dest (one extra exists() each)
  concurrency: 16, // objects streaming at once (default 8)
  stopOnError: false, // true → sequential, bail at first failure
  onProgress: ({ done, key, status }) => console.log(done, key, status),
});
```

| Field | Contents |
| --- | --- |
| `transferred` | Source keys copied to the destination. |
| `skipped` | Keys skipped because they already existed. Omitted when none. |
| `errors` | Per-key `{ key, error }` failures. Omitted when every key wins. |

Each object is streamed download-to-upload — the destination never buffers a whole large file. **Body, content type, and user metadata travel; `etag`/`lastModified` are destination-assigned and `Cache-Control` is not carried.** Metadata is dropped when the destination has no metadata support (`dest.capabilities.metadata` is `false`, e.g. Bunny, Appwrite, PocketBase) rather than failing each key; any other destination rejection surfaces as a per-key error. Like the bulk forms, `transfer` doesn't throw on partial failure. `transformKey` maps the _logical_ key (each instance applies its own `prefix` independently). The source's keys are walked up front (bodies still stream one at a time), so each progress report carries `total` alongside `done`, plus a `status` of `"transferred"`, `"skipped"`, or `"failed"` (failed keys are counted too, so `done` reaches `total` unless `stopOnError` bails). Also exposed as the CLI `transfer` command and an MCP `transfer` tool — the MCP tool needs `--allow-writes` **and** an operator-fixed destination (`files … mcp --allow-writes --to '<json>'`); the agent can't choose where data goes.

## `sync` — repeatable mirrors

`transfer` copies everything it walks; `sync(source, dest, options?)` (also a top-level export) uploads only what's **new or changed** and can prune what the source no longer has — the tool for keeping a backup or replica current on a schedule.

```ts
import { sync } from "files-sdk";

const { uploaded, skipped, deleted, errors } = await sync(from, to, {
  prefix: "uploads/",
  compare: "etag", // default; "size", or (source, dest) => boolean
  prune: true, // delete dest keys the source no longer has — destructive
  dryRun: false, // true → return the plan without writing anything
});
```

`destPrefix` scopes the destination walk (compare + prune) when `transformKey` re-homes keys; it defaults to `prefix`. ETags only match across providers that compute them the same way — use `compare: "size"` (or a function) between different backends. Like `transfer`, it doesn't throw on partial failure. With a `signal`, the prune deletes in batches of 100 and stops before the next batch once aborted; the unpruned keys come back in `errors` as aborted. **From Box, OneDrive, SharePoint, or Bunny Storage, `prune` only works on one flat folder.** They list one folder, so `sync` throws `Unsupported`, before changing anything, if the prune would delete a key in a subfolder (or any key, with a `transformKey` that renames). To mirror a tree, run `sync` without `prune` for each folder (see [`listAll`](#listall)), collect the `uploaded`, `skipped`, and `errors` keys, and delete the destination's other keys once all folders are done. Also the CLI `sync` command and, with `mcp --allow-writes --to '<json>'`, an MCP `sync` tool.
