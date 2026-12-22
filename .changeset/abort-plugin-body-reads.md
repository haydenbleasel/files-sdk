---
"files-sdk": patch
---

`contentType()`, `validation()`, `dedup()` and `encryption()` now stop reading a streamed upload when its `signal` aborts, and cancel the source. Before, aborting while the source was stalled left the upload hanging.
