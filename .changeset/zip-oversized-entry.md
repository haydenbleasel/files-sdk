---
"files-sdk": patch
---

Close the download of an entry that `zip()` refuses for being 4 GiB or larger. The archive failed with `Unsupported`, but the entry's download had already been opened and stayed that way, holding a connection to the provider.
