---
"files-sdk": patch
---

Keyed uploads in `files-sdk/client` and the `useFiles()` bindings now send `contentType` exactly as given. It used to be lowercased, parameters included, which broke case-sensitive values such as `multipart/mixed; boundary=AbC`.
