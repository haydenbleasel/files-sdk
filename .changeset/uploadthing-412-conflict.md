---
"files-sdk": patch
---

Report a `412` that the UploadThing SDK throws as `Conflict` in `files-sdk/uploadthing`. It came back as `Provider`, so it was retried like an outage, while the adapter's own reads already mapped the same status to `Conflict`.
