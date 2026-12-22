---
"files-sdk": patch
---

`bunS3({ client: Bun.s3 })`, the documented way to share Bun's own client with `files-sdk/bun-s3`, now type-checks. The `client` option's type asked `write()` to accept any `ArrayBufferView`, which `Bun.S3Client` doesn't declare.
