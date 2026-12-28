---
"files-sdk": patch
---

Drop a leading `/` from the key when `url()` signs a URL on `files-sdk/supabase`, as every other call does. `url("/a.txt")` threw `NotFound` for a file that `head("/a.txt")` and `download("/a.txt")` could read.
