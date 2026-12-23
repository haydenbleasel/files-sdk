---
"files-sdk": patch
---

`files-sdk/supabase` now reads slashes in a key the same way on every call. A leading `/` is dropped everywhere, so `delete("/a.txt")` removes what `upload("/a.txt")` stored. Writing to `a//b.txt` or `dir/` throws `Invalid`: it was stored as `a/b.txt` or `dir`, which the same key couldn't read back.
