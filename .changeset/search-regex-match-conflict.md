---
"files-sdk": patch
---

`files search` now fails with `Invalid` when `--regex` is combined with a different `--match` mode. Before, `--match` was ignored and the pattern ran as a regular expression.
