---
"files-sdk": patch
---

Stop overlapping writes to one key from deleting the object in `tiering({ fallback: true })` from `files-sdk/tiering`. Two uploads that routed to different tiers each deleted the other's copy, and `tier()` deleted an object uploaded while it was moving the previous one, so the key could end up in neither tier while every call succeeded.

An upload, copy, or move now evicts only the copy the other tier held before it started, and rejects with `Conflict` if an overlapping write removed what it stored. `tier()` checks the source again before deleting it, and throws `Conflict` if the object was written or deleted in the meantime.
