---
"files-sdk": patch
---

`files.search()` now says that lookbehind is not supported when a regular expression uses it. The pattern was already refused, but with a misleading "too complex" error.
