---
"files-sdk": patch
---

Check the length of a regex `search` pattern before compiling it in the `files-sdk/api` gateway. A pattern over `maxSearchPatternLength` was refused only after it had been compiled, and compiling a long one is slow: on Bun, a 139 KB request from a caller allowed to `search` blocked the server for about 16 seconds. An over-long pattern now gets its `422` right away.
