---
"files-sdk": patch
---

Say in the help text of `files upload --dir` that symlinks inside the directory are skipped. They always were, but nothing said so, and the command reports success without them.
