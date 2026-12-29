---
"files-sdk": patch
---

Let a write through `files-sdk/versioning` go ahead when another call removes the key at the same moment. An `upload()`, `copy()`, `move()`, or `delete()` that overlapped a `delete()` of its key could reject with `NotFound` instead of running, so an upload's new content was never stored. There is nothing left to snapshot in that case, so the write now runs without a version.
