---
"files-sdk": patch
---

`files-sdk/bun-s3` now throws `Invalid` for a key that starts with `/` or contains `\`. Bun's S3 client drops leading slashes and turns `\` into `/`, so a call such as `delete("/a")` silently acted on the object `a`.
