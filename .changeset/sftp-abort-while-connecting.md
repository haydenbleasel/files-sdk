---
"files-sdk": patch
---

`files-sdk/sftp` now honors an abort or timeout that fires while it is still connecting. The operation used to run anyway once the connection was up, so a timed-out upload could overwrite a newer file, and an abandoned streamed download left its connection open. The connection is now closed without running the operation.
