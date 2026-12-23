---
"files-sdk": patch
---

`copy()` and `move()` with `files-sdk/azure` now throw `Invalid` when the two keys differ only in `\` and `/`. Azure stores a backslash in a blob name as a slash, so both name one blob, and moving `a/b.txt` to `a\b.txt` deleted it.
