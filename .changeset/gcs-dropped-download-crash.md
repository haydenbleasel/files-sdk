---
"files-sdk": patch
---

Keep a streamed download that is given up on from ending the process on `files-sdk/gcs` and `files-sdk/firebase-storage`. When the stream was cancelled, or its `signal` aborted, before Cloud Storage had answered, Google's client threw an error that no caller could catch. A gateway that proxies downloads from either one ran into this when a visitor left while a file was still opening.
