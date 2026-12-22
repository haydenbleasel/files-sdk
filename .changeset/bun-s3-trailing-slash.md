---
"files-sdk": patch
---

`files-sdk/bun-s3` now throws `Invalid` for a key that ends in `/` when the running Bun would drop the slash. Before Bun 1.5 the S3 client sent `folder/` as `folder`, so `delete("folder/")` deleted the object `folder`. Bun 1.5 and later keep the slash, and such keys work there as before.
