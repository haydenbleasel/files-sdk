---
"files-sdk": patch
---

`cache({ ttl: 0 })` now works with a `store` that saves records as JSON, such as Redis or a KV namespace. The "never expires" marker did not survive serialization, so every read was a miss.
