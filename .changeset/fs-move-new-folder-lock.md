---
"files-sdk": patch
---

Lock the destination of a `move()` on `files-sdk/fs` whose folder doesn't exist yet. The lock file goes in that folder, so the move went ahead without one. A process moving another file onto the same key at that moment could leave the body of one beside the metadata of the other, and a reader could get such a mix.
