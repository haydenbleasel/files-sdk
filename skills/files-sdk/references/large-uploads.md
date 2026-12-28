# Large & resilient transfers

Four per-call options on `upload`/`download` for big objects. All are single-key options — none are available in the [bulk array form](bulk-and-transfer.md) (except `multipart`, which is a per-item field there, and `onProgress`, which carries the item `key` there).

## `multipart` — parallel parts

Splits a body into parts, uploads them in parallel, stitches them server-side. The robust path past the single-request limit (5 GB on S3) and for `ReadableStream` bodies of unknown length.

```ts
// Defaults: 5 MiB parts, 4 in flight.
await files.upload("backups/db.tar", stream, { multipart: true });

// Or tune it:
await files.upload("backups/db.tar", stream, {
  multipart: { partSize: 16 * 1024 * 1024, concurrency: 8 },
});
```

- **S3 + S3-compatible** (incl. R2 HTTP): runs through the optional `@aws-sdk/lib-storage` peer dep, falling back to a single `PutObject` for small bodies. **Unknown-length `ReadableStream` bodies auto-engage multipart even without the flag.**
- **OneDrive / SharePoint**: bodies over 250 MB (and any `multipart` request) use a chunked upload session.
- **GCS / Firebase**: switch to a resumable upload; `partSize` maps to chunk size.
- **Azure Blob**: maps `partSize`/`concurrency` to parallel block-upload tuning.
- **Dropbox**: streams `ReadableStream` bodies through its upload session chunk-by-chunk (never buffers the whole file); `partSize` rounds to a 4 MiB multiple. Buffered bodies over 150 MB use a concurrent session with `dropbox` 10.47+ (`concurrency` chunks in parallel, default 4; `concurrency: 1` keeps it sequential).
- Everything else either streams natively or only takes a buffered body, so it ignores the flag — except the `fetch` S3 engine (`files-sdk/s3-fetch`, or `client: "fetch"` on `r2`/`minio`/`rustfs`/`garage`/`seaweedfs`), which throws rather than buffer a body it was asked to chunk, unless a `control` is passed too (then a known-length body goes up in parts).

Adapters that chunk natively round `partSize` to their own granularity (OneDrive → 320 KiB multiple, GCS/Firebase → 256 KiB); S3 adapters raise `partSize` to the 5 MiB per-part minimum and, when the body's length is known, until it fits S3's 10,000-part cap (an unknown-length stream can't be fitted, so very large streams need a big enough `partSize`). Memory footprint is up to `partSize × concurrency`. Multipart is still **one `upload` call** for retries/timeouts/cancellation — a failure retries the whole call, not a part. To retry individual parts and pause/resume, use `control` below.

## `control` — resumable uploads

Pass an `UploadControl` (exported from `files-sdk`) to drive a pause-able, resumable, **cross-process** upload.

```ts
import { Files, UploadControl } from "files-sdk";

const control = new UploadControl();
const result = files.upload("backups/db.tar", file, {
  control,
  multipart: { partSize: 16 * 1024 * 1024 },
  onProgress: ({ loaded, total }) =>
    console.log(total ? `${Math.round((loaded / total) * 100)}%` : `${loaded}`),
});

control.pause(); // stop dispatching new parts; in-flight parts settle; `result` stays pending
control.resume(); // pick up where it left off
await result;
```

It's an `AbortSignal`-style handle: a plain object you construct and drive from outside.

- **`pause()`** stops dispatching new parts (in-flight ones finish). Session preserved — the moment to `toJSON()` and persist.
- **`resume()`** continues a paused upload.
- **`abort()`** cancels **and discards the provider-side session** (cleans up the partial upload a provider might bill/retain). Terminal — the token can't be resumed. (Aborting via the `signal` option instead _keeps_ the session for later resume.)
- `control.status` (`"idle"|"uploading"|"paused"|"completed"|"aborted"|"error"`) and `control.loaded`/`control.total` track progress for a UI.

### Resume across processes

`control.toJSON()` is a small JSON-serializable token. Persist it (disk, a DB row), then rebuild with `UploadControl.from(token)` and call `upload` again with the **same body** — the SDK discovers what already landed and uploads only the rest.

```ts
// First run — pause and persist.
const control = new UploadControl();
files.upload("backups/db.tar", file, { control }).catch(() => {});
// …once a session exists, control.toJSON() is populated…
await writeFile("upload.json", JSON.stringify(control.toJSON()));

// Later — new process / after a crash.
const token = JSON.parse(await readFile("upload.json", "utf8"));
await files.upload("backups/db.tar", file, {
  control: UploadControl.from(token),
});

// …or give up on it: discard the provider session from the token.
await files.abortUpload("backups/db.tar", token);
```

- **Discarding a persisted session:** `UploadControl.from(token).abort()` can't discard anything — a control only reaches the adapter while `upload()` drives it — so it just marks itself aborted. Use `files.abortUpload(key, token)`: same logical key, token must match (else it throws before discarding), already-gone sessions resolve, `ReadOnly` on a read-only view. Appwrite only deletes a still-partial file.
- **Not in the browser client.** `UploadControl` runs where `Files` (and its credentials) runs: server, worker, CLI. `files-sdk/client` and `useFiles` send each file in one request (gateway or presigned URL), can't pause, and can't resume across a reload.

### Requirements & support

- **Known-length body only** (`File`, `Blob`, `ArrayBuffer`, typed array, `string`). A bare `ReadableStream` is rejected — a consumed stream can't be replayed. Keep the `File` handle around (as a browser upload widget does).
- **Cross-process resume:** S3 + S3-compatible on either engine (`files-sdk/s3-fetch` and `client: "fetch"` included; the token is the same on both, and carries the `UploadId`; resume via `ListParts`, abort via `AbortMultipartUpload`), GCS, Firebase, Google Drive, Azure, OneDrive, SharePoint, Dropbox, Vercel Blob, local `fs`, FTP, and SFTP (these three stage to `<key>.fls-part` and rename onto the key on completion, so a partial upload is never visible at the key), Supabase (TUS), Appwrite, Cloudinary.
- **In-process only** (`toJSON()` can't resume in a new process): Box, bun-s3, memory.
- **Throws** an `Unsupported` `FilesError` when `control` is passed: Netlify Blobs, UploadThing, PocketBase, Bunny Storage, Convex, WebDAV, the R2 Workers binding, and the rest.
- `partSize`/`concurrency` come from `multipart` and tune the same trade-off (both positive integers, else `Invalid` before any request); each part is retried individually under the call's retry policy.
- Opening the session, the resume probe, and finalizing run like parts: per-attempt `timeout`, the caller's `signal` / `control.abort()`, and retries on transient `Provider` errors. A session that opens after its attempt timed out is discarded when it lands. A finalize retry that finds the session gone throws a permanent `Provider` error saying the object may already exist (first failure in `cause`): `head()` it before re-uploading.

> The Supabase (TUS), Appwrite, and Cloudinary resumable drivers are built to each provider's documented protocol and covered by mocked tests, but haven't been exercised against a live account — verify end-to-end before relying on them in production.

## `range` — byte-range downloads

Fetch a contiguous slice instead of the whole object — the primitive behind video seeking and resuming an interrupted download.

```ts
// Bytes 0–1023 inclusive → 1024 bytes (HTTP Range semantics, NOT slice()).
const head = await files.download("video.mp4", {
  range: { start: 0, end: 1023 },
});

// Omit `end` to read from an offset to EOF — e.g. resume a partial download.
const rest = await files.download("video.mp4", { range: { start: 1024 } });
```

Both bounds are **0-based** and `end` is **inclusive**. The returned `StoredFile.size` reflects the range length, not the full object. A range that starts at or past the end of the object (any range of an empty one) throws `Invalid`; an `end` past the last byte is fine. **Supported** by adapters with a native range primitive: S3 + S3-compatible (both engines, incl. R2 HTTP and the R2 Workers binding), bun-s3, GCS, Firebase, Azure, Google Drive, Dropbox, Box, OneDrive, SharePoint, Cloudinary, UploadThing, PocketBase, WebDAV, FTP, SFTP, Vercel Blob (public mode), `fs`, and memory. **Throws** an `Unsupported` `FilesError` on Appwrite, Bunny Storage, Convex, Netlify Blobs, Supabase, and Vercel Blob (private mode) rather than silently downloading the whole object and slicing it — check `files.capabilities.rangeRead` to branch at runtime.

## `onProgress` — upload progress

```ts
await files.upload("big.iso", file, {
  onProgress: ({ loaded, total }) =>
    bar.set(total ? loaded / total : undefined),
});
```

`total` is present for buffered bodies, omitted for unknown-length streams. Granularity:

- A `ReadableStream` body reports byte-by-byte as the adapter consumes it.
- A buffered body reports `{ loaded: 0, total }` then `{ loaded: total, total }` — _unless_ the adapter reports true progress itself.
- **S3 + S3-compatible** report true byte-level progress for every body type, including multipart, via `@aws-sdk/lib-storage` (the optional peer dep must be installed to use `onProgress` there).

Only fires while in flight and on success; a failed upload emits no final event, and on retry progress restarts. It's fire-and-forget: a throwing `onProgress` never fails or retries the upload. The bulk `upload([...])` form's `onProgress` additionally carries the item `key`.
