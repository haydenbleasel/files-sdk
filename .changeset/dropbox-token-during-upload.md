---
"files-sdk": patch
---

Refresh the access token during a long upload on `files-sdk/dropbox`. An upload sent in several requests checked the token once, at the start, so one that ran past the token's expiry failed with `Unauthorized`, and the upload had to start over. With `refreshToken`, or a function as `accessToken`, streamed uploads now check it before each request, as resumable uploads already did. So do large buffered uploads with `multipart: { concurrency: 1 }`. One that sends its parts in parallel still uses the token it started with.
