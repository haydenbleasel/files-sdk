---
"files-sdk": patch
---

`files --dry-run mcp --allow-writes` now fails with `Invalid`. Before, the MCP server ignored `--dry-run` and its write tools changed real objects.
