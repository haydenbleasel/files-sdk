---
"files-sdk": patch
---

A streamed `download()` on `files-sdk/gcs` and `files-sdk/firebase-storage` no longer reports the compressed size for an object stored with `Content-Encoding: gzip`. Google's SDK decompresses those on the way out, so the stream yielded a different number of bytes; `size` is now `0` (unknown) for them.
