---
"files-sdk": patch
---

Keep the file when `move()` on `files-sdk/ftp` or `files-sdk/sftp` gets two spellings of one path that differ in a folder's trailing dots or spaces, such as `dir./a.txt` and `dir/a.txt`. A Windows server reads both as the same file and refuses the rename because the target exists. The adapter then deleted that target to make room, which was the only copy. The move now fails and the file stays, as it already did when only the letter case differed.
