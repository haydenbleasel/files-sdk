---
"files-sdk": minor
---

Support resumable uploads (`upload(key, body, { control })`) on the `fetch` S3 engine: `files-sdk/s3-fetch`, and `r2()`, `minio()`, `rustfs()`, `garage()`, and `seaweedfs()` with `client: "fetch"`, the default inside Cloudflare Workers. A body of known length goes up in parts over S3's multipart API, so it can be paused, aborted, resumed in a later process from `control.toJSON()`, or discarded with `files.abortUpload()`, and each part is retried on its own, all without any `@aws-sdk/*` package. `multipart: { partSize, concurrency }` tunes the parts. The session token is the one the AWS SDK engine writes, so an upload started on one engine can be resumed on the other. `files.capabilities.resumable` is now `true` on these adapters, where a `control` used to throw `Unsupported`. `multipart` without a `control` still throws there, and its error now points to `control`.
