---
"files-sdk": patch
---

Don't describe another writer's blob in the result of a `ReadableStream` upload on `files-sdk/vercel-blob`. The blob is looked up once it is stored. When another upload had replaced it by then, the result paired that blob's `size` and `lastModified` with this upload's `etag`. The lookup is now used only when its `etag` matches, and the result otherwise reports the bytes sent.
