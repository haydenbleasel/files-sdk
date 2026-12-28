---
"files-sdk": patch
---

Keep the local file when `files download` fails. `--out` and `--out-dir` emptied an existing file before the first byte arrived, so a dropped connection or a `--timeout` replaced a good copy with part of a new one. The body now goes to a temporary file in the same folder and takes the old file's place once all of it has arrived. A failed download, or one stopped with Ctrl-C, leaves nothing behind.
