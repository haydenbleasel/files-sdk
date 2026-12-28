---
"files-sdk": patch
---

Accept file names up to 245 bytes on `files-sdk/fs`. An upload or copy writes to a temporary file first, and that file's name held the key's whole last segment plus an ID, so a name over about 200 bytes went past what the filesystem allows and failed with `ENAMETOOLONG`. The temporary file is now named after the ID alone.
