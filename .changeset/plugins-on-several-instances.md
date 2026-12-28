---
"files-sdk": patch
---

Let one `tiering()`, `failover()` or `signedUrlPolicy()` serve several `Files` instances. When the same plugin object was installed on two instances, for example from a shared `plugins` array, the instance created last won: the cold tier and the secondaries used its `timeout`, `retries` and `signal` for calls made on the other instance, and `signedUrlPolicy()` decided from its adapter whether to cap a `url()`. An aborted `signal` on the newer instance could cancel the older one's calls. Each instance now gets its own copy of these plugins.
