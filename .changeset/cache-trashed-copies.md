---
"files-sdk": patch
---

Read trashed copies and versions fresh when `files-sdk/cache` runs with `files-sdk/soft-delete` or `files-sdk/versioning`. After a key was deleted, uploaded again and deleted again, `head()` and a cached `download()` of its trash key kept returning the first deletion until the `ttl` ran out, and a version that `limit` had pruned could still be downloaded. Keys under those plugins' prefixes now skip the cache, and live keys are cached as before.
