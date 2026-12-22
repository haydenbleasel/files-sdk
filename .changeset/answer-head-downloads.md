---
"files-sdk": patch
---

The `files-sdk/api` gateway now answers a `HEAD` download itself, with the headers a proxied `GET` would send, when a `GET` would redirect to a signed URL. It used to redirect the `HEAD` too, to a URL signed for `GET` only, which S3 and compatible providers refuse with 403. Redirects to a permanent public link and `downloadMode: "redirect"` are unchanged.
