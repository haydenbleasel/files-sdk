---
"files-sdk": patch
---

Refuse `.` and `..` as keys on `files-sdk/gcs` and `files-sdk/firebase-storage`. Google Cloud Storage doesn't allow either as an object name, but its client put them into the request path as they are, where they address the bucket instead of an object: `exists("..")` was true, and `delete("..")` sent a request to delete the bucket itself. Every call that names such a key now throws an `Invalid` error before any request.
