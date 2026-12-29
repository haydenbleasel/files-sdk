---
"files-sdk": patch
---

Refuse an `accountName` that would send requests to another host on `files-sdk/azure`. Without an `endpoint`, the name goes in front of `.blob.core.windows.net`. A name such as `evil.example/` ended the host early, so an app that took it from a request sent its credentials and the uploaded file to `evil.example`. A name with a `/`, `\`, `?`, `#`, `@`, or `:` in it now throws `Invalid` when the adapter is created.
