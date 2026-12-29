---
"files-sdk": patch
---

Make `unzip()` in `files-sdk/zip` faster on large entries. Checking each entry's CRC-32 took about half the time of extracting a stored entry. Extracting one 200 MB stored entry from memory now takes about 2.5 seconds on Node instead of 4, and 1.6 instead of 3.1 on Bun.
