---
"files-sdk": patch
---

`delete()` of a missing key with `files-sdk/gcs` and `files-sdk/firebase-storage` is now a no-op, as it is on S3 and most other adapters, instead of throwing `NotFound`. In a bulk delete the key is reported in `results`. A missing bucket still throws.
