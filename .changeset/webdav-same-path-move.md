---
"files-sdk": patch
---

`copy()` and `move()` with `files-sdk/webdav` now do nothing when both keys name the same path, such as `a/b.txt` and `a//b.txt`. The request used to be sent, and a server that clears the destination of a move first would delete the file. Other servers answered 403, which surfaced as `Unauthorized`. The FTP and SFTP adapters already worked this way.
