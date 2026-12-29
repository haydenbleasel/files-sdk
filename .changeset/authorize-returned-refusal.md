---
"files-sdk": patch
---

Refuse the request when the gateway's `authorize` hook returns `false`, `null`, or a `Response` in `files-sdk/api`. TypeScript rejects all three, but a plain JavaScript hook, or a check typed `any`, that returned one to say no gave the caller full access instead. The answer is now a `403`, as it is for an empty string or a `0`, which `return userId && { keyPrefix }` can produce. Returning nothing still allows, so throw when there is no session.
