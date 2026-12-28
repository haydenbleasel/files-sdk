---
"files-sdk": patch
---

Cancel the upload session of a large or `multipart` upload that fails or is aborted on `files-sdk/onedrive` and `files-sdk/sharepoint`. Each attempt left its session open, and Microsoft Graph kept the bytes it had received until the session expired.
