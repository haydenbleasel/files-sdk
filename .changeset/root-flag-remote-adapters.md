---
"files-sdk": patch
---

The CLI's `--root` flag, and `root` in `files-sdk/loader`, now apply to `ftp`, `sftp` and `webdav`. Before, they were ignored for these providers, so files were read and written outside the directory you named unless `root` was in `--config-json`.
