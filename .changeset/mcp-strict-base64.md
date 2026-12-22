---
"files-sdk": patch
---

The `files mcp` `upload` tool now fails with `Invalid` when `base64` isn't valid base64. Before, invalid characters were skipped and corrupt bytes were stored as a success. The upload tools in `files-sdk/ai-sdk`, `files-sdk/openai` and `files-sdk/claude` now also accept URL-safe base64, as the MCP tool already did.
