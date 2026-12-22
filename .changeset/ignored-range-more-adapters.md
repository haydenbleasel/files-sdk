---
"files-sdk": patch
---

A ranged `download()` with `files-sdk/cloudinary`, `files-sdk/uploadthing`, `files-sdk/vercel-blob` or `files-sdk/client` that fails because the server ignored the byte range now closes the response, instead of leaving the transfer of the whole file open.
