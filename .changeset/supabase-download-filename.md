---
"files-sdk": patch
---

`url()` on `files-sdk/supabase` now reads the filename in `responseContentDisposition` correctly. A name with a `;` was cut off, an escaped `"` kept its backslash, and a UTF-8 `filename*` was ignored, so non-ASCII names downloaded under their ASCII fallback, including through the gateway.
