---
"files-sdk": patch
---

Don't fail a finished resumable upload (`upload(key, body, { control })`) on `files-sdk/bun-s3`, `files-sdk/ftp`, and `files-sdk/sftp` when a `timeout` or the caller's `signal` fires during the metadata lookup that follows it. The file was already stored, but the call rejected with a timeout and couldn't be resumed. It now resolves with the size of what was sent.
