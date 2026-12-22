---
"files-sdk": patch
---

Public `url()` on `files-sdk/vercel-blob` now links to the store an explicit `token` belongs to. With `BLOB_STORE_ID` set to a different store, uploads and reads used the token's store while `url()` returned a link into the other one. A `storeId` option still wins.
