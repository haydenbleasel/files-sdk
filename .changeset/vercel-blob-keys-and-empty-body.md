---
"files-sdk": patch
---

`files-sdk/vercel-blob` now stores an empty string, which failed with "body is required". A key with a `.` or `..` path segment throws `Invalid` on upload, download, signed upload, and as a copy or move destination, because the blob's URL resolves to a different blob and a download returned that one's bytes. A key with `//`, which Vercel Blob doesn't allow, throws `Invalid` instead of a `Provider` error that was retried.
