---
"files-sdk": patch
---

Fix two 10-second stalls on `files-sdk/fs`. Two moves between the same files in opposite directions, with the names in different cases (`P.txt` to `q.txt` and `Q.txt` to `p.txt`), waited for each other's lock on macOS and Windows until it expired. And an upload, copy, move or delete of `a.txt` waited out the lock when a key like `a.txt.lock.fls-tmp/x` had put a folder at the lock's path.
