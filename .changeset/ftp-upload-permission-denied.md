---
"files-sdk": patch
---

An upload or copy with `files-sdk/ftp` that the server refuses with `550 Permission denied` now throws `Unauthorized` instead of `NotFound`.
