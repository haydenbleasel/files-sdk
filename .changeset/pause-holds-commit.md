---
"files-sdk": patch
---

Hold a resumable upload that is paused during its last part. `control.pause()` reported `paused`, but the upload then committed and resolved without a `resume()`. On adapters that commit parts in a separate step (the S3 family and Azure), it now waits, as documented.
