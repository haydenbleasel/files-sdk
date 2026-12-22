---
"files-sdk": patch
---

`files --provider s3` and `files-sdk/loader` now fail with `Invalid` when only one of `--access-key-id` and `--secret-access-key` is given. Before, the lone flag was ignored and the request was signed with the ambient AWS credentials.
