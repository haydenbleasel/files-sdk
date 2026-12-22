---
"files-sdk": patch
---

Streamed downloads from adapters that read through Node streams (`files-sdk/ftp`, `files-sdk/sftp`, `files-sdk/fs`, `files-sdk/google-drive`, `files-sdk/webdav`, `files-sdk/onedrive`) no longer look empty when the transfer fails before you read the body. On Node, `file.stream()` or `file.text()` returned zero bytes without an error in that case. They now reject with the transfer's error.
