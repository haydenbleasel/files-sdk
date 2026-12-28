---
"files-sdk": patch
---

Refuse a `maxSize` or `minSize` in `signedUploadUrl()` that isn't a whole number of bytes, and a `minSize` above the `maxSize`. Both now throw `Invalid`. A limit read from a missing environment variable is `NaN`, which was signed as `null`: on S3 that made an upload form no upload could pass, and nothing pointed at the option.
