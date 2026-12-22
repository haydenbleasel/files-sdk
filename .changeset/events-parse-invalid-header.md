---
"files-sdk": patch
---

`files events parse` now fails with `Invalid` (exit 2) when `--header` has a name or value HTTP doesn't allow. Before, it exited with 5, the code for a backend failure that is safe to retry.
