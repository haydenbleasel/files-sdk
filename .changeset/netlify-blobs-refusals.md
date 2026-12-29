---
"files-sdk": patch
---

Report what `@netlify/blobs` itself refuses as `Invalid` on `files-sdk/netlify-blobs`: a key that starts with `/` or is longer than 600 bytes, metadata over the size limit, and a store name or deploy ID it doesn't accept. These came back as `Provider`, so a call that could never succeed was retried, and a gateway answered it like an outage at the provider.
