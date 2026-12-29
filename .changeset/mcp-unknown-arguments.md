---
"files-sdk": patch
---

Refuse a call to the `files … mcp` server that has an argument the tool doesn't have. Unknown arguments were dropped without a word, so a model that sent `dry_run` instead of `dryRun` to `sync` with `prune` really deleted the destination's files, and a `condition` passed to `move`, which doesn't take one, was ignored. The call now fails before anything runs, and the error names the argument, so remove any extra arguments your client sends. The options inside `range`, `multipart`, and `condition` are checked the same way.
