---
"files-sdk": patch
---

Match keys that contain a line break with `**`. `files.search("**")`, any pattern with a `**` in it, and `files.events.on()` from `files-sdk/events` skipped them, while `*` already matched them. `**` now matches every key, as its error message says.
