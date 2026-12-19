---
"files-sdk": patch
---

`files-sdk/sftp` now requires host verification for connections it opens. Supply a trusted OpenSSH SHA256 fingerprint with `hostFingerprint` or `SFTP_HOST_FINGERPRINT`, or provide `connectOptions.hostVerifier`. Verify preconnected clients before passing them to the adapter.
