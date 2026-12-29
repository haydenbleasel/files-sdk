---
"files-sdk": patch
---

Ignore an `onProgress` that throws or rejects in `files-sdk/client` and the React, Vue, and Svelte `useFiles`, as `files.upload()` on the server already does. A bug in a progress bar made a finished upload reject, and an async callback that failed became an unhandled rejection.
