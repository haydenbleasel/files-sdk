---
"files-sdk": patch
---

Stop the WebDAV adapter (`files-sdk/webdav`) from reporting success for a request the server refused under Digest auth. `webdav` before 5.12 resolves a `401` instead of throwing it once Digest auth is in play (`authType: "digest"`, or `"auto"` against a server that answers with a Digest challenge), and Apache sends a `401` to a signed-in account that lacks the right. So for a read-only account, or with wrong credentials, `upload()` returned a result for a file that was never stored, `delete()` resolved with the file still there, and `download()` returned the server's error page as the file's content. The adapter now checks the response itself for those three verbs, and they reject as `Unauthorized` on every supported `webdav` version. `copy()` and `move()` go through the library's own `COPY` and `MOVE`, where a refused one still resolves before 5.12, so install `webdav` 5.12 or later with Digest auth. No peer range change.
