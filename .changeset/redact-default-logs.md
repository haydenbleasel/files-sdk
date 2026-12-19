---
"files-sdk": patch
---

The default loggers in `files-sdk/api` and `files-sdk/events` now omit raw errors, request details and object keys. Use a custom `onError` hook for restricted diagnostics.
