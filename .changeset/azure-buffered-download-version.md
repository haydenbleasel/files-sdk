---
"files-sdk": patch
---

Read a single version of a blob in a buffered `files-sdk/azure` download. A blob over 4 MiB is read in several requests, and one that was overwritten in between came back as part old file and part new, with the new `etag`. The requests now all name the version whose metadata is returned. If the blob is overwritten during the read, `download()` reads the new version once, then fails with `Conflict` if that one is overwritten too. A whole-file download also makes one request fewer.
