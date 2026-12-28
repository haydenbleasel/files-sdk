---
"files-sdk": patch
---

Skip folder objects when `files-sdk/zip` archives a `{ prefix }`. The S3 console and other tools make a "folder" by storing an empty object whose key ends in `/`, and one of those under the prefix made `zip()` and `zipTo()` throw `Invalid` ("empty path segment"). Only empty objects are skipped, and passing such a key explicitly still throws.
