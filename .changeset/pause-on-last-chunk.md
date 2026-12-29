---
"files-sdk": patch
---

Hold a resumable upload that is paused during its last chunk on `files-sdk/fs`, `files-sdk/ftp`, `files-sdk/sftp`, `files-sdk/box`, `files-sdk/bun-s3`, and `files-sdk/memory`. These adapters put the object in place in a step of its own, but the upload went on to that step and resolved without a `resume()`, so it could no longer be aborted either. It now waits, as S3 and Azure uploads do.
