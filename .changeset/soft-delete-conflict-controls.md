---
"files-sdk": patch
---

Apply the caller's `signal`, `timeout` and `retries` while `files-sdk/soft-delete` works out why a delete conflicted. When the move into the trash fails with `Conflict`, the plugin looks for the trashed file in its way. Those lookups ignored the options passed to `delete()`, so it could keep running after its timeout or an abort. It now stops looking and throws the original `Conflict`.
