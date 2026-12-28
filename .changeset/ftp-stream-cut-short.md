---
"files-sdk": patch
---

Fail a streamed download from `files-sdk/ftp` that the server cuts short. With `as: "stream"`, the stream ended normally when the server closed the data connection part way through the file, so a truncated file looked complete. The stream now ends only after the server confirms the transfer, and errors with the server's reply otherwise, as a buffered download already did.
