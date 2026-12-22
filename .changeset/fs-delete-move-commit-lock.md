---
"files-sdk": patch
---

With `files-sdk/fs`, a `delete()` or `move()` that runs at the same time as an upload to the same key no longer damages the upload's metadata. The uploaded file could lose its content type and metadata, or end up with those of the moved file.
