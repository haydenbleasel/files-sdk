---
"files-sdk": patch
---

A ranged `download()` with `files-sdk/box`, `files-sdk/dropbox`, `files-sdk/google-drive` or `files-sdk/pocketbase` that fails because the server ignored the byte range now closes the response. The transfer of the whole file used to stay open behind the error.
