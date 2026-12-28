---
"files-sdk": patch
---

Unlock the source stream of an upload that fails while a `signal` or `timeout` is set, on `files-sdk/s3` and the adapters built on it, `files-sdk/bun-s3`, and `files-sdk/dropbox`. Since 3.3.1 the stream stayed locked, so it couldn't be cancelled. `transfer()` and `sync()` left one source connection open for every key the destination refused, and stopped making progress once the source client ran out of them.
