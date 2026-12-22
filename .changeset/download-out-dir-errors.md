---
"files-sdk": patch
---

`files download --out-dir` now reports a key it can't write in `errors` and keeps going, as it does for a key it can't fetch. Before, the first local write failure ended the command: later keys weren't written and the ones already written weren't reported. `--stop-on-error` still stops at the first failure.
