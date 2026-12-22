---
"files-sdk": patch
---

Aborting a stream upload with `files-sdk/ftp` no longer blocks an injected `client`. When the source stream had stalled, the transfer never ended, so every later call on that adapter waited forever. The transfer now ends as soon as the upload is aborted. The server keeps the part it had received, as it already did when an aborted upload closed its own connection.
