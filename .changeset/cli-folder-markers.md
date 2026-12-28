---
"files-sdk": patch
---

Create a directory for a folder marker in `files download --out-dir`. A marker is the empty object that storage consoles create for a folder, with a key that ends in `/`. It was written as a file with the folder's name, so every key inside that folder then failed. A key that ends in `/` and does hold bytes is now refused with `Invalid`.
