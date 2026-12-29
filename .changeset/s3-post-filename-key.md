---
"files-sdk": patch
---

Refuse a key that contains `${filename}` when `signedUploadUrl()` is called with `maxSize` on `files-sdk/s3` and the adapters built on it. S3 replaces that text in a presigned POST with the name of the uploaded file, so a form signed for `uploads/${filename}` let its holder write any key under `uploads/`, not only the one that was signed. It now throws an `Invalid` error. A presigned PUT, without `maxSize`, still takes such a key literally.
