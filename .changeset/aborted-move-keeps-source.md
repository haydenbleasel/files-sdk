---
"files-sdk": patch
---

Keep the source of a `move()` that is aborted or times out while it is copying, on adapters without a native rename. The call rejected at once, but where the provider's copy can't be cancelled (for example the R2 binding, Google Cloud Storage, Firebase Storage, `files-sdk/bun-s3`, Netlify Blobs, Box, OneDrive, SharePoint, or Appwrite) the move ran on in the background and then deleted the source. If you had written the key again by then, the new object was lost.
