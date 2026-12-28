---
"files-sdk": patch
---

Fail a resumable upload on `files-sdk/ftp` or `files-sdk/sftp` whose partial file was removed on the server while it ran, by a cleanup job for example. The next chunk went into a new, empty partial, so the upload resolved with a file that was missing its beginning, and that file replaced the previous version. The previous version now stays. A server that can't report the size of the partial also fails the chunk instead of having it appended blindly.
