---
"files-sdk": patch
---

`files-sdk/fs` no longer reports a file as missing while it is being overwritten. Under Bun on Linux, `download()`, `head()` and `copy()` could throw `NotFound`, and `exists()` could return `false`, for a key that was there the whole time.
