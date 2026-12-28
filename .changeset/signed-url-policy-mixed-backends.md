---
"files-sdk": patch
---

Apply `maxExpiresIn` from `files-sdk/signed-url-policy` when only some backends behind the instance can sign. This is a security fix.

You're affected if you use `signedUrlPolicy({ maxExpiresIn })` together with `tiering()` or `failover()`, and at least one of the backends can't create expiring URLs (such as `files-sdk/fs`, `files-sdk/memory`, or a public Vercel Blob store) while another can. There, `url()` without an `expiresIn` returned a URL signed with the adapter's own default, usually an hour, however short the cap was. `signedUploadUrl()` was always capped.

`url()` is now pinned to the cap whenever any backend can sign, and throws `Unsupported` for a key on a backend that can't expire its links. URLs you've already handed out keep working until the lifetime they were signed with runs out. To cut them off sooner, move or delete the objects, or revoke the credentials that signed them.
