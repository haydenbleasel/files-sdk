---
"files-sdk": patch
---

The `fetch` S3 engine (`files-sdk/s3-fetch`, and `client: "fetch"` on `files-sdk/r2`, `files-sdk/minio`, and `files-sdk/rustfs`) now handles objects stored with a `Content-Encoding` such as `gzip`, which `fetch` decodes on its own. A byte range of one throws `Unsupported` instead of returning no bytes or a retried decompression error, and a streamed download reports `size: 0` (unknown) instead of the compressed size.
