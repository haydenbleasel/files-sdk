---
"files-sdk": patch
---

`files-sdk/ftp` no longer locks up an injected `client` when a streamed download is aborted or times out before its transfer starts. The abandoned transfer used to hold the client for good, so every later call on it waited forever. The download now stops before the transfer and hands the client to the next call.
