---
"files-sdk": patch
---

Send the whole body when the gateway proxies a file whose size the provider doesn't keep. `head()` reports a size of 0 for a Netlify blob written outside the SDK and for every PocketBase file, and the gateway took that to mean an empty file. On Node servers a Netlify blob like that downloaded as an empty file, with `Content-Length: 0` and a 200. A proxied PocketBase file answered every `Range` request with a 416, so video couldn't seek. The gateway now reads the start of the body to tell the two apart. It uses the size the download reports, and otherwise sends no `Content-Length`.
