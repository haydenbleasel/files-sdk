---
"files-sdk": patch
---

`copy()` with `files-sdk/sftp` now works for empty files. It used to fail with a `Provider` error after already emptying an existing file at the destination.
