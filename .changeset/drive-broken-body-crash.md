---
"files-sdk": patch
---

Stop a dropped connection from ending the Node process during a streamed `files-sdk/google-drive` download. The adapter requests the file's metadata and content together. If the content's connection dropped while the metadata was still on its way, Node threw an uncaught `error` event. The failure now reaches whoever reads the stream.
