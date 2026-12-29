---
"files-sdk": patch
---

Ask for a new user delegation key on `files-sdk/azure` when a call stops waiting for one. With a `credential`, URLs signed at the same time share one key request. If that request's connection had died, every later `url()`, `signedUploadUrl()`, and `copy()` waited on it as well, so a `timeout` failed each of them and retries didn't help. Once a call times out or is aborted, the next one sends its own request.
