---
"files-sdk": patch
---

Refuse a bucket name that would send requests to another host on `files-sdk/s3-fetch`. With virtual-hosted URLs, the default there, the name goes in front of the endpoint's host. A name such as `evil.example/` ended the host early, so an app that took it from a request sent the signed call and the uploaded file to `evil.example`. The same goes for `accountId` on `files-sdk/r2` and `namespace` on `files-sdk/oracle-cloud`. A value with a `/`, `\`, `?`, `#`, `@`, or `:` in it now throws `Invalid` when the adapter is created.
