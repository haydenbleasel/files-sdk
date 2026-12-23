---
"files-sdk": patch
---

`files-sdk/azure` now refuses a key with a `.` or `..` path segment as `Invalid` on every method. The blob URL resolved those segments, so `delete("a/../b.txt")` deleted `b.txt`, and a key such as `../other/x` reached a different container. In a bulk delete only the refused key fails.
