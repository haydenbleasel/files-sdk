---
"files-sdk": patch
---

Ignore a rejected promise from an async `onFailover` in `files-sdk/failover`. It became an unhandled rejection, which ends the process by default, so a metrics call that failed during an outage could take the app down with it. A handler that threw synchronously was already ignored.
