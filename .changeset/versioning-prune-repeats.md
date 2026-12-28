---
"files-sdk": patch
---

Keep older versions when writes fail under `versioning({ limit })` in `files-sdk/versioning`. A failed upload, copy, move or delete leaves behind the snapshot it took, so each retry added another copy of the same object. The next write that succeeded counted those copies towards `limit` and could prune every other version. Repeated snapshots of one object are now pruned first. Two uploads of the same bytes still count as two versions.
