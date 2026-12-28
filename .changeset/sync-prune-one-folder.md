---
"files-sdk": patch
---

Stop `sync({ prune: true })` from deleting files the source still has when the source is Box, OneDrive, SharePoint, or Bunny Storage. Those adapters list one folder without its subfolders, so every mirrored file in a deeper folder looked like a leftover and was deleted. `sync` now throws `Unsupported`, before it uploads or deletes anything, when a prune would delete such a file. Pruning a single flat folder works as before. The same goes for a source that uses `tiering()` or `failover()` with one of these adapters behind it. The [`sync` docs](https://files-sdk.dev/docs/api/sync) show how to mirror a whole tree.
