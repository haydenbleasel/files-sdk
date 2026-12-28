---
"files-sdk": patch
---

Stop a dropped connection from ending the Node process when a streamed `files-sdk/azure` download hasn't been read yet. If the connection dropped, or the call's `signal` aborted, between `download(key, { as: "stream" })` and the first read, Node threw an uncaught `error` event. The failure now reaches whoever reads the stream. `files-sdk/onedrive` had the same problem with a custom client that returns Node streams.
