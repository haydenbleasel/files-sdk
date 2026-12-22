---
"files-sdk": patch
---

`validation()` now throws `Invalid` when `maxSize` or `minSize` is `NaN` or negative. A limit read from a missing environment variable (`Number(undefined)`) used to turn the size check off silently.
