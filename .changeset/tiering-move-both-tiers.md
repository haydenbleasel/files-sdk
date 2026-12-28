---
"files-sdk": patch
---

Clear the source from both tiers when `tiering({ fallback: true })` from `files-sdk/tiering` moves an object. Both tiers can hold a key after a failed eviction or an upload through a presigned URL, and a move used to take one copy and leave the other, so the old content reappeared at the source key. With `softDelete()` in front, a deleted file could come back that way. Copying or moving a key onto itself also no longer moves the object to the other tier.
