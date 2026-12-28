---
"files-sdk": patch
---

Don't describe another writer's object in an upload's result on `files-sdk/s3` and the adapters built on it. Resumable uploads and uploads of a `ReadableStream` look the object up once it is stored. When another upload had replaced it by then, the result paired that object's `size`, `contentType`, and `lastModified` with this upload's `etag`. The lookup is now used only when its `etag` matches, and the result otherwise describes what was sent.
