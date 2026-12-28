---
"files-sdk": patch
---

Keep a file's metadata on `files-sdk/fs` when it is read while moves take it away and back. A `head()`, `download()` or `copy()` that met it halfway through two moves in a row returned the body without its content type, ETag and metadata. Reading a file that something else wrote into the folder in the last 20 milliseconds now waits until it is that old.
