---
"files-sdk": patch
---

Keep credentials out of the CLI's error for malformed JSON in `--config-json` and `--to`. The error repeated the JavaScript engine's message, which can quote the text around the mistake, so a missing quote could put part of a secret key on stderr and in your logs. It now names the flag, and the position when the engine reports one.
