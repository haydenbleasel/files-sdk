---
"files-sdk": patch
---

A resumable upload with `files-sdk/fs` now fails if its partial file is removed while the upload is running. It used to finish with a file of the right size whose first bytes were all zeros.
