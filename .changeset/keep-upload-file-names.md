---
"files-sdk": patch
---

Keyed uploads in `files-sdk/client` and the `useFiles()` bindings now report the original `File` and its name in upload progress when `contentType` overrides the file's own type. The name used to come through as `"blob"`, and `file` was an unnamed `Blob`.
