---
"files-sdk": patch
---

`files-sdk/ftp`, `files-sdk/sftp`, `files-sdk/webdav` and `files-sdk/box` now throw `Invalid` for a key that ends in a slash, like the other folder-based adapters. The slash used to be dropped, so `delete("docs/")` could delete a file named `docs`. A `list()` prefix that ends in a slash works as before.
