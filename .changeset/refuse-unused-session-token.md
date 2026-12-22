---
"files-sdk": patch
---

The CLI's `--session-token`, and `sessionToken` in `files-sdk/loader`, now fail with `Unsupported` on providers other than `s3` and `s3-fetch`. Before, the token was ignored, so temporary credentials were rejected by the provider with no hint why.
