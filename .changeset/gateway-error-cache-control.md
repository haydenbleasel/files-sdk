---
"files-sdk": patch
---

Send `Cache-Control: private, no-store` with every JSON answer from the `files-sdk/api` gateway, errors included. Download URLs are the same for every tenant, and a failed download went out without the header that a successful one has. A CDN that caches a `404` by default, as CloudFront does, could then answer one tenant with another's.
