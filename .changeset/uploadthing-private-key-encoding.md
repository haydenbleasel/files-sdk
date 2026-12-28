---
"files-sdk": patch
---

Encode the key in signed URLs for private files on `files-sdk/uploadthing`. `url()`, `head()`, `exists()`, `download()` and `copy()` signed the key as written, so `Invoice #42.pdf` was signed as `Invoice ` and `mine/../yours.txt` as `yours.txt`. Signed URLs now encode the whole key, as the public URLs already did.
