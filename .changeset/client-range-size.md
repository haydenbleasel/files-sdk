---
"files-sdk": patch
---

Report the right `size` for `download(key, { range })` in `files-sdk/client` and `useFiles` when the response has no `Content-Length`. `Bun.serve` sends some proxied ranges without one, for example from `files-sdk/fs`, and the slice then had a `size` of 0. The client now reads the size from `Content-Range`.
