---
"files-sdk": patch
---

`copy()` and `move()` with `files-sdk/supabase` now refuse a destination with a `.` or `..` path segment as `Invalid`, like every other method. The object was stored under a key no other call could reach, so a move lost it. Under Bun, `download()` also reports the stored content type without an added `;charset=utf-8`.
