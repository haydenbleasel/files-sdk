---
"files-sdk": patch
---

Let `files events parse --format` run when `FILES_SDK_PROVIDER` is set to an empty string, as a CI job or a `.env` file often does. It failed with `--provider is required`, although `--format` is enough on its own and the rest of the CLI treats the empty variable as unset.
