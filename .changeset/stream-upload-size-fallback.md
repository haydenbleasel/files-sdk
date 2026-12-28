---
"files-sdk": patch
---

Report the bytes sent when the size of a `ReadableStream` upload can't be looked up on `files-sdk/supabase`, `files-sdk/vercel-blob`, and `files-sdk/bunny-storage`. A failed lookup, such as a Supabase policy that allows writes but not reads, reported `size: 0` for a file that was stored in full, and `usage()` counted no bytes for it.
