---
"files-sdk": patch
---

Extract an archive whose comment contains the ZIP end-record signature with `unzip()` from `files-sdk/zip`. The comment's bytes were read as the end of the archive, so a valid file was refused as corrupt.
