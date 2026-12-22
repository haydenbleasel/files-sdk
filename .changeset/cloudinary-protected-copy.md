---
"files-sdk": patch
---

`copy()` on `files-sdk/cloudinary` now works for `private` and `authenticated` assets. It handed Cloudinary the source's unsigned delivery URL, which Cloudinary refuses to serve for those types; it now uses a signed one, which needs an API key and secret and an asset with a stored format.
