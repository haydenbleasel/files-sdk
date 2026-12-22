---
"files-sdk": patch
---

`files-sdk/gcs` and `files-sdk/firebase-storage` now throw `Invalid` when they are created with a `defaultUrlExpiresIn` that isn't a whole number of seconds from 1 to 604800. A zero, negative, or `NaN` value used to fail as a retried `Provider` error on every `url()` call, or sign a URL that had already expired.
