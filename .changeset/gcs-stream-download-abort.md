---
"files-sdk": patch
---

Stop an `as: "stream"` download on `files-sdk/gcs` and `files-sdk/firebase-storage` when its `signal` aborts. The signal was ignored once `download()` had returned, so the body kept arriving after the abort. Reading it now fails with an `AbortError` and the request is cancelled.
