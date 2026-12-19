---
"files-sdk": patch
---

`files-sdk/ftp` now uses explicit TLS by default and rejects unknown security settings. Set `secure: "implicit"` for implicit FTPS. Plaintext connections require an explicit `secure: false` or `FTP_SECURE=false` and expose credentials and file contents.
