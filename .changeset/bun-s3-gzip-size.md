---
"files-sdk": patch
---

Report the right `size` for a downloaded gzip object on `files-sdk/bun-s3`. Bun decompresses an object stored with `Content-Encoding: gzip` as it reads it, but the file kept the compressed size, so `size` didn't match the bytes `download()` returned. A streamed download still reports the stored size, which is all that's known before the body is read.
