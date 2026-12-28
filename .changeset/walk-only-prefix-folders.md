---
"files-sdk": patch
---

Read only the folders a `prefix` needs in `list()` on `files-sdk/fs`, `files-sdk/ftp`, `files-sdk/sftp` and `files-sdk/webdav`, and in `listAll()` and `search()`, which are built on it. These adapters read every folder under the root and dropped the keys that didn't match, so `list({ prefix: "docs/" })` took as long as listing everything, and failed when any other folder couldn't be read. They now go only into folders that lead to the prefix or can hold a match.
