---
"files-sdk": patch
---

Refuse the same flags with `files --dry-run` as without it. A dry run printed a plan and exited `0` for an `upload` with no `--file` or `--stdin`, a `download` with no destination or with `--out` or `--range` for several keys, and `list --all --delimiter`, all of which the real command refuses with exit code `2`. A `download` with no destination is also refused before it contacts the provider.
