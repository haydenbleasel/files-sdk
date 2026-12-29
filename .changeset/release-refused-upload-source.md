---
"files-sdk": patch
---

Let go of the source stream when an upload fails on `files-sdk/azure`, `files-sdk/supabase`, `files-sdk/vercel-blob`, `files-sdk/bunny-storage`, `files-sdk/google-drive`, `files-sdk/dropbox`, `files-sdk/ftp`, and `files-sdk/sftp`. A refused upload left its source open and locked. `transfer()` and `sync()` then kept one source connection open for every key the destination refused, and stopped making progress once the source client ran out of them. On Node, aborting a stream upload to Supabase or Vercel Blob left the source open as well. A failed `copy()` on Bunny Storage now closes the download it was reading.
