---
"files-sdk": patch
---

Report real MIME types for image and video assets on `files-sdk/cloudinary`. The adapter put Cloudinary's format after `image/` or `video/`, so a JPEG was `image/jpg`, an SVG `image/svg`, a PDF `image/pdf`, a QuickTime file `video/mov`, and an MP3 `video/mp3`. They are now `image/jpeg`, `image/svg+xml`, `application/pdf`, `video/quicktime`, and `audio/mpeg`. Cloudinary upload events from `files-sdk/events` report the same types.

**Check code that reads `contentType` from this adapter before you upgrade.** Anything that compares it to `image/jpg` or `image/pdf`, or takes Cloudinary's format from the part after the `/`, stops matching. The guide to private Cloudinary files did that, and its complete route deletes a file whose format isn't on its list, so a copy of it would now delete every JPEG, PDF and MOV it is asked to accept. The guide now compares MIME types.
