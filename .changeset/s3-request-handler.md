---
"files-sdk": patch
---

`s3()` now accepts `requestHandler`, which it passes to the AWS SDK's `S3Client`. Use it to raise the SDK's limit of 50 connections (`requestHandler: { httpsAgent: { maxSockets: 200 } }`), set timeouts, or go through a proxy. Before, the only way was to change the client behind `files.raw`.
