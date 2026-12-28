---
"files-sdk": patch
---

Refuse a second key for the same local file in `files download --out-dir`. Two keys can name one file there: `a//b` and `a/b` always do, and `Report.txt` and `report.txt` do on a disk that ignores case, as macOS and Windows disks usually do. The last one used to overwrite the others while all of them were reported as downloaded. The first key you list is now kept, and the others are reported in `errors` with the code `Invalid`.
