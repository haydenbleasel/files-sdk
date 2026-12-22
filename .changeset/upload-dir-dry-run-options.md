---
"files-sdk": patch
---

`files upload --dir --dry-run` now prints the content type, cache control and metadata it would store, and rejects a malformed `--metadata` pair. Before, it left them out and exited 0.
