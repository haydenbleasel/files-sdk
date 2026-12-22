---
"files-sdk": patch
---

`list()` with `files-sdk/onedrive` now pages past the first page when the injected Graph `client` uses the `beta` API version. It used to refuse its own cursor as `Invalid`.
