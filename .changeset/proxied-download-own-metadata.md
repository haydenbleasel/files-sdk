---
"files-sdk": patch
---

Describe a proxied download by the object it sends when that object is replaced mid-request, in the gateway (`files-sdk/api` and every framework binding). The gateway calls `head()` and then `download()`. When another version was written between the two, the response carried the new body with the old `Content-Length`, `ETag`, and `Last-Modified`. On Node, a longer replacement was cut short and a shorter one left the client waiting for bytes that never came. When the two calls report different ETags, a whole-file response now takes its headers from `download()`. A proxied download also uses the size that `download()` reports, so a file whose `head()` has no size, as on `files-sdk/pocketbase`, no longer arrives empty. Range responses are unchanged.
