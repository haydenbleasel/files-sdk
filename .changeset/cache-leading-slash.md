---
"files-sdk": patch
---

`cache()` on an instance with a `prefix` now treats `"/a"` and `"a"` as the same key, as the instance itself does. Before, writing or deleting through one spelling left reads of the other serving the old cached object.
