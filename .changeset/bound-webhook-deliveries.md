---
"files-sdk": patch
---

`files-sdk/events` now limits webhook deliveries to 1 MiB by default and returns HTTP 413 when the declared or streamed body exceeds the limit. Set `maxBodySize` in bytes on `files.events.webhook()` for larger batches.
