---
"files-sdk": patch
---

The `files-sdk/api` gateway no longer sends the stored size as `Content-Length` when it proxies an object the provider decodes on download (one stored with `Content-Encoding: gzip`). That size is the compressed one, so browsers cut the file short or failed the download. The header, and the size in `X-Files-Meta`, are now left out for those responses.
