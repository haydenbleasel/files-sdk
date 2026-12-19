---
"files-sdk": patch
---

`files-sdk/api` now rejects invalid `maxUploadSize` settings and applies the current cap to proxy uploads and unsettled completions even when their tokens predate a policy change. A file that met its original token limit is preserved if a later policy rejects it.
