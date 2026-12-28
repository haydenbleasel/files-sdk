---
"files-sdk": patch
---

Aborting an upload, or letting its `timeout` run out, now cancels the `ReadableStream` being uploaded. If the stream had stalled, most adapters rejected the call but went on waiting for the next chunk, so the source stayed open. With `s3()` and the S3-compatible adapters that also left an unfinished multipart upload in the bucket, which S3 stores and bills until something removes it. A lifecycle rule for incomplete multipart uploads clears the ones already there. The R2 Workers binding still reads the stream to its end, because its `put()` can't be aborted.
