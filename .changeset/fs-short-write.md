---
"files-sdk": patch
---

Write every byte of a resumable upload on `files-sdk/fs`. When the disk filled up during a chunk, the system could store only the start of it, and the upload carried on from the end of the chunk. It then resolved with a file that was cut short or had a gap of zeros in it, and replaced the version that was there. It now writes the rest of the chunk, so a full disk fails the upload with the system's error and the previous file stays.
