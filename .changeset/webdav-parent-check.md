---
"files-sdk": patch
---

Send fewer requests on `files-sdk/webdav` when writing into a folder that exists. An upload, copy or move asked the server about every folder on the way to the key, one request each, so writing `a/b/c/file.txt` took three of them before the upload itself. It now asks about `a/b/c` alone, and checks the rest only when that folder isn't there.
