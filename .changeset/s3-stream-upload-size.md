---
"files-sdk": patch
---

Report the real size of a `ReadableStream` upload on `files-sdk/s3` and the adapters built on it when the credentials may write but not read. The size came only from a `HeadObject` after the upload, so a refused or failed lookup reported `size: 0` for a file that was stored in full, and `usage()` counted no bytes for it. The result now falls back to the number of bytes sent.
