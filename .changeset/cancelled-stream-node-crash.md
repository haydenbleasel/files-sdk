---
"files-sdk": patch
---

Keep a streamed download that is cancelled from ending the Node process. Cancelling a stream from `files-sdk/google-drive`, `files-sdk/webdav`, or `files-sdk/azure` just as its data began to arrive, or aborting its `signal` then on `files-sdk/webdav`, threw `Invalid state: Controller is already closed` where no caller could catch it. `transfer()` and `sync()` cancel the download of a file the destination refuses, so a single key that a plugin such as `validation()` turned down could end the process. Bun wasn't affected.
