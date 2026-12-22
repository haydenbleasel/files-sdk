---
"files-sdk": minor
---

`download({ range })` now throws `Invalid` on every adapter when the range starts at or past the end of the object, including any range of an empty object. Before, the result depended on the adapter: `files-sdk/s3` and the other S3-compatible adapters threw `Provider`, while `files-sdk/memory`, `files-sdk/fs`, `files-sdk/ftp`, `files-sdk/sftp`, `files-sdk/webdav`, and the `files-sdk/r2` binding returned an empty file. An `end` past the last byte still returns everything up to it. If you relied on an empty result to detect the end of a file, catch the `Invalid` error or compare against `head()`'s `size` instead.
