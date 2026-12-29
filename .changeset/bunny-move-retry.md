---
"files-sdk": patch
---

Repeat only the delete when a `move()` on `files-sdk/bunny-storage` is retried after its copy. Every retry downloaded and uploaded the file again. If the first delete had gone through and only its response was an error, the move then failed with `NotFound` although the file had arrived. A move that is aborted during its copy also leaves the source in place.
