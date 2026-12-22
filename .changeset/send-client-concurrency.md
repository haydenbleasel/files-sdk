---
"files-sdk": patch
---

Bulk `delete`, `exists` and `head` calls in `files-sdk/client` and the `useFiles()` bindings now honor the client's `concurrency` option and its default of 4. The option only applied to uploads and downloads before, and these calls ran at the gateway's own default.
