---
"files-sdk": patch
---

`files-sdk/openai`, `files-sdk/ai-sdk`, `files-sdk/claude` and `files mcp` now return fixed messages for storage failures, including partial failures in MCP bulk operations. SDK validation feedback and error codes remain available. `files-sdk/fs` also omits the local root path from its directory validation error.
