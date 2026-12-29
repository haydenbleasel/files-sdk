---
"files-sdk": patch
---

Keep a `files` command going when whatever reads its stderr goes away, as in `files --verbose transfer … 2>&1 | head`. The first progress line written after that ended the command with an error, which left a `transfer` or `sync` half done. The work now runs to the end, and the exit code reports its result.
