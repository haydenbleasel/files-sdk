---
"files-sdk": patch
---

Request one user delegation key for URLs signed at the same time on `files-sdk/azure` with a `credential`. Each `url()` or `signedUploadUrl()` call that ran before the first key arrived used to request its own, so a page signing 100 thumbnails on a cold start sent 100 key requests.
