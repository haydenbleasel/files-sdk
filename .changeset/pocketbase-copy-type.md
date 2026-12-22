---
"files-sdk": patch
---

`copy()` and `move()` with `files-sdk/pocketbase` now send the source file's content type with the copy. Before, every copy was sent as `application/octet-stream`.
