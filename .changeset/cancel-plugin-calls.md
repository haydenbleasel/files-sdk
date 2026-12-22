---
"files-sdk": patch
---

Calls that `versioning()`, `dedup()` and `tiering()` make on your behalf (snapshots, pruning, lookups and evictions) now honor the `signal`, `timeout` and `retries` you pass to the operation. Before, a stuck provider could hang the call forever, and an already-aborted delete still wrote a snapshot.
