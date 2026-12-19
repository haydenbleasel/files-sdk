---
"files-sdk": patch
---

The `files mcp` server now limits `list` and `search` to 10,000 scanned entries, 1,000 results and 1 MiB of JSON per call by default. Check `truncated` before treating results as complete. Operators can set `--max-scan`, `--max-results` and `--max-result-bytes`.
