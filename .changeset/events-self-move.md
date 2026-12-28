---
"files-sdk": patch
---

Raise no events when `files.move()` is given the same key twice under `events({ sdk: true })` in `files-sdk/events`. Such a move changes nothing, but it raised a `deleted` event and then a `created` one, so a handler that cleans up after deleted files could act on one that still exists.
