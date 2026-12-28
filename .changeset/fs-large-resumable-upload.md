---
"files-sdk": patch
---

Complete resumable uploads of any size on `files-sdk/fs`. The last step read the whole file into memory to hash it, so an upload over 2 GiB failed on Node after every byte had been written, and a smaller one briefly needed as much memory as the file. It now hashes the file in pieces.
