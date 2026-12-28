---
"files-sdk": patch
---

Refuse limits that are `NaN` or negative in `cache()`, `signedUrlPolicy()` and `unzip()`. A limit read from a missing environment variable is `NaN`, and nothing is ever over it, so the check was silently off: `unzip()` accepted an archive of any size, `cache()` kept entries forever and never evicted a key, and `signedUrlPolicy()` signed uploads without a usable size limit. A negative `maxEntries` made `cache()` loop forever. These now throw `Invalid`, as `validation()` already does, and `signedUrlPolicy({ maxUploadSize })` refuses such a `maxSize` from the caller too. `Infinity` still means no limit, including for `maxUploadSize`, where it used to produce upload forms that didn't work. A `ttl` of `0` or below still turns off expiry in `cache()`.
