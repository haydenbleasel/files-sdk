---
"files-sdk": patch
---

`files-sdk/ftp` and `files-sdk/sftp` now throw `Invalid` when `FTP_PORT` or `SFTP_PORT` is not a port number from 1 to 65535. A typo such as `22x` used to be passed on, so every call failed with a connection error that did not mention the setting.
