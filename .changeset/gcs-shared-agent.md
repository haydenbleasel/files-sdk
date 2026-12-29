---
"files-sdk": patch
---

Keep the other requests going on Node when a download from `files-sdk/gcs` or `files-sdk/firebase-storage` ends early. When a streamed download was cancelled or aborted, or lost its connection, Google's client closed every connection it had open in the process, not only that one. All other uploads and downloads in progress then failed, or never finished on `@google-cloud/storage` 7 and 8.0. A visitor who left halfway through a file from a proxying gateway did this to everyone else. Only the connection of the download that ended is closed now. Bun wasn't affected.
