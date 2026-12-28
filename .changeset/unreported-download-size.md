---
"files-sdk": patch
---

Handle downloads whose size isn't known in `files-sdk/cache` and `files-sdk/usage`. When a provider sends no length, as with a compressed response, the adapter reports a size of 0. `cache()` took that as a body small enough to cache, so it read the whole file into memory whatever `maxBytes` said. It now returns such a download as it is, without caching it. `usage()` counted 0 bytes for a body read with `text()`, and now counts the bytes of the text.
