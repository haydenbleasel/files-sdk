---
"files-sdk": patch
---

Report a timeout on the server as a timeout on the client (`files-sdk/client` and the React, Vue, and Svelte hooks). When a storage call ran into its `timeout` behind the gateway, a bulk call's errors had `timedOut` and `aborted` set, but a single call such as `head("a.txt")` left both `false`, so it looked like any other provider failure. The gateway now sends the two flags for single calls too. An upload that fails this way ends with the status `"error"`, not `"aborted"`, since nobody cancelled it.
