---
"files-sdk": patch
---

`usageByGroup()` from `usage()` no longer drops a group named `__proto__`, which matters when group names come from clients.
