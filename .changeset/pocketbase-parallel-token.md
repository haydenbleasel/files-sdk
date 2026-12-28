---
"files-sdk": patch
---

Look up the record and request the file token at the same time on `files-sdk/pocketbase`. `download()`, `copy()`, and `url()` waited for one before asking for the other, which cost a signed-in client an extra round trip on every call.
