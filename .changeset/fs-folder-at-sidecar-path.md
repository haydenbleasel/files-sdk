---
"files-sdk": patch
---

`files-sdk/fs` now copes with a folder that is named like a key's sidecar file, such as `report.meta.json/` next to `report`. `move("report", …)` used to carry that whole folder along, and `delete("report")` removed the file but then failed. Moving a file onto a key whose sidecar name is taken by a folder is now refused with `Conflict` before anything moves, instead of after the file had moved without its metadata.
