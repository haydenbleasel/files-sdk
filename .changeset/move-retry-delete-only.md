---
"files-sdk": patch
---

Retry only the delete when `move()` has already copied the object, on adapters without a native rename. A retry used to copy the object again. If the delete had gone through and only its response was lost, the move then failed with `NotFound` even though the object had arrived.
