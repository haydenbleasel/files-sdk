---
"files-sdk": patch
---

Stop `sync({ prune: true })` deleting an object it has just uploaded. When the destination listed a key under another spelling than the source used (`a//b.txt` on `files-sdk/fs`, a case-only difference on a disk that ignores case, or a leading slash onto an instance with a `prefix`), the listed name looked like a leftover and was pruned after the upload. Such a key is now kept, and pruned only once the destination lists both spellings. A leading slash onto a prefixed destination also no longer uploads unchanged files again on every run.
