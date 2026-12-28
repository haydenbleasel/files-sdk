---
"files-sdk": patch
---

Stop the body of a `download()` that fails on its metadata lookup, on `files-sdk/supabase` and `files-sdk/cloudinary`. Both adapters request the two together. When only the lookup failed, a streamed Supabase download left its response open on Node, holding a connection, and a Cloudinary download kept reading the whole file into memory after the call had thrown.
