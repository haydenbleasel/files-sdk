---
"files-sdk": patch
---

Close the body of a streamed `download()` that fails on its metadata request, on `files-sdk/google-drive`, `files-sdk/onedrive` and `files-sdk/sharepoint`. The adapters request the metadata and the body together. When only the metadata request failed, for example because it was rate limited, nobody read the body, and it kept its connection open. The call still fails with the metadata request's error.
