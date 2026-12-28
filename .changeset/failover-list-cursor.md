---
"files-sdk": patch
---

Keep a paginated listing on one backend in `failover()` from `files-sdk/failover`. When a backend went down or recovered partway, the next page was requested from another backend with a cursor it couldn't read. Depending on the backend, `listAll()` failed, repeated keys, or ended early with no error, and a `sync({ prune: true })` reading from that instance then deleted the objects it hadn't seen.

A cursor now records which backend issued it, and later pages come from that backend. If it's down, the listing rejects with its error and can be started again. Cursors saved before this release are read as the primary's.
