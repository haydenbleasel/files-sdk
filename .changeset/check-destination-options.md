---
"files-sdk": patch
---

The `--to` JSON of `files transfer`, `files sync` and `files mcp` now accepts `keyPrefix`, the name of the `--key-prefix` flag, as well as `prefix`. An unknown key now fails with `Invalid`. Before, `keyPrefix` and any misspelled key were ignored, so `sync --prune` could write to and delete from the whole destination instead of the prefix you named.
