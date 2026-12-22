---
"files-sdk": patch
---

`list({ limit })` above 1000 on `files-sdk/r2` with a Workers binding now returns a page of up to 1000 keys and a cursor, as the HTTP clients do, instead of failing with R2's "MaxKeys params must be positive integer <= 1000" error.
