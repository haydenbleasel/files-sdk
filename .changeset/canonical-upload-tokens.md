---
"files-sdk": patch
---

Accept only one spelling of an upload token in the gateway (`files-sdk/api` and every framework binding). The holder of a valid token could present it again in a different form after `complete` had accepted the upload. The gateway then treated it as a new upload with a new `uploadId`: `onUploadComplete` ran again, and on uploads proxied through the gateway the approved bytes could be replaced. This affected gateways that pass a `completions` store, and hooks that rely on `uploadId` to recognize a repeat. A token still gave access only to its own key, with its own size limit and expiry. Any other spelling now gets a `401`.
