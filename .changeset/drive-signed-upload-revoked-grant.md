---
"files-sdk": patch
---

`signedUploadUrl()` with `files-sdk/google-drive` now throws `Unauthorized` when Google rejects the credentials, for example because the refresh token was revoked. It used to throw a `Provider` error and retry it, unlike every other method.
