---
"files-sdk": patch
---

Stop a `transfer` or `sync` on the `files … mcp` server when the client cancels the call. The server carried on to the end, so a cancelled `sync` with `prune` still deleted every file it had planned to. It now stops after the requests in flight, or after the current batch of up to 100 deletes. A client that times out also cancels the call, so raise its timeout if a large mirror takes longer than that.
