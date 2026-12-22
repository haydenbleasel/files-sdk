---
"files-sdk": patch
---

The `files-sdk/api` gateway now removes an upload that `onUploadComplete` or the size check rejects even when the client disconnects before the response. The removal used to be cancelled along with the request, which left the refused object in storage. It is now bounded by its own 10 second timeout.
