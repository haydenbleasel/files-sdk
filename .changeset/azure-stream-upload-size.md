---
"files-sdk": patch
---

Report the bytes sent as the `size` of a `ReadableStream` upload on `files-sdk/azure`. The size came from looking the blob up after the upload. When the credentials may write but not read, the result said `size: 0` for a blob stored in full, and when another upload had already replaced the blob, it gave that blob's size beside this upload's `etag`. The lookup is gone, which also saves a request.
