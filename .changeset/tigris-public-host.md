---
"files-sdk": patch
---

Correct the `publicBaseUrl` advice for `files-sdk/tigris`. Its description suggested the API endpoint, `https://<bucket>.fly.storage.tigris.dev`, but Tigris serves public objects from a separate domain, so public links should use `https://<bucket>.t3.tigrisfiles.io` or a custom domain. Only the description changes.
