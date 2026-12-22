---
"files-sdk": patch
---

`upload()` with `files-sdk/google-drive` no longer fails with `NotFound` when the file it is replacing is deleted at the same moment. The file is now created instead. A stream body can't be sent twice, so an upload from a stream still fails in that case.
