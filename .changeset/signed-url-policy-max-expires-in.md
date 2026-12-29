---
"files-sdk": patch
---

Let `signedUrlPolicy({ maxExpiresIn: Infinity })` mean no limit, as it does for `maxUploadSize`. Every `url()` without an `expiresIn` threw `Invalid` instead, because the policy asked for a link that lasts forever. A `maxExpiresIn` of `0` or a fraction such as `90.5` failed on those same calls, and is refused with `Invalid` when you create the policy.
