---
"files-sdk": patch
---

Ignore a rejected promise from an async `onProgress` in `transfer()`, `sync()`, resumable uploads, and conditional uploads on the S3 family. It became an unhandled rejection, which ends the process by default, while plain and bulk uploads already ignored it.
