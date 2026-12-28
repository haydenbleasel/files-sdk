---
"files-sdk": patch
---

Don't fail a finished resumable upload (`upload(key, body, { control })`) on `files-sdk/s3` and the adapters built on it when a `timeout` or the caller's `signal` fires during the metadata lookup that follows it. The object was already stored and its session gone, so the call rejected with a timeout and a resume failed with `NotFound`. It now resolves with the size and type of what was sent. `control.abort()` still rejects. A custom resumable driver can opt in by calling the new `onCommitted` option its `complete()` receives.
