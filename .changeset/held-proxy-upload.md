---
"files-sdk": patch
---

Refuse a proxied upload that is still arriving when `complete` accepts it, in the gateway (`files-sdk/api` and every framework binding). With a `completions` store, the proxy `PUT` answers `409` once the upload is complete, but it only checked when the request started. A client that sent a second `PUT` for its own upload early and finished it later could replace the bytes `onUploadComplete` had approved. The gateway now checks again when the body ends, before the bytes are stored. This affected gateways with a `completions` store on adapters that upload through the gateway. Gateways without a store are unchanged: the token stays writable until it expires.
