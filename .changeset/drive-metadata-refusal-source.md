---
"files-sdk": patch
---

Let go of the source stream when `files-sdk/google-drive` refuses a key or metadata that is over Drive's 124-byte limit. On Node, the refused upload left its source open and locked. `transfer()` and `sync()` then kept one source connection open for each of those files, and stopped making progress once the source client ran out of them.
