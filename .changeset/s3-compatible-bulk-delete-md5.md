---
"files-sdk": patch
---

Send `Content-MD5` with a bulk `delete()` on the S3-compatible adapters, and on `files-sdk/s3` with a custom `endpoint`. The AWS SDK sends a CRC32 checksum instead, which Oracle Cloud and Yandex don't document as accepted for this request, and Alibaba Cloud lists `Content-MD5` as required. On such a service every key in the call failed, while deleting keys one at a time worked. Requests to AWS itself are unchanged.
