---
"files-sdk": patch
---

Refuse to resume an upload with a body smaller than what its session already holds. On `files-sdk/fs`, `files-sdk/memory` and other adapters that track a byte offset, `upload()` with `UploadControl.from(token)` stored the bytes of the earlier body and reported success. It now throws an `Invalid` `FilesError`, and the session can still be resumed with the original body.
