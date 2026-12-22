---
"files-sdk": patch
---

`upload()` with `files-sdk/box` no longer fails with `NotFound` when the file it is replacing is deleted at the same moment. The file is now created instead.
