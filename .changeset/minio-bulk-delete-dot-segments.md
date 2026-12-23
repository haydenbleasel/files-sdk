---
"files-sdk": patch
---

A bulk `delete()` with `files-sdk/minio` now refuses a key with a `.` or `..` path segment as `Invalid`. MinIO resolved it inside the batch request, so deleting `["a/../b.txt"]` deleted `b.txt`. The other keys in the call are still deleted.
