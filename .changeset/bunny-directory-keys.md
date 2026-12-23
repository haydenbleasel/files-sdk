---
"files-sdk": patch
---

`files-sdk/bunny-storage` now refuses a key that ends in `/` as `Invalid`. Such a key names a directory, and Bunny deletes a directory with everything in it, so `delete("docs/")` could remove every file under `docs`. `move()` between two spellings of one path (`/a.txt` and `a.txt`, `a//b.txt` and `a/b.txt`) is now a no-op instead of deleting the file.
