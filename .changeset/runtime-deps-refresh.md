---
"files-sdk": patch
---

Refresh the runtime dependencies: `commander` 15.1, `fflate` 0.8.4, `mime` 4.1.2, `p-map` 7.1.2 and `safe-regex2` 5.1.2, plus `@modelcontextprotocol/sdk` 1.32 for the MCP server. No behaviour changes in the SDK: `zip()` still writes classic ZIP only and fails closed at the ZIP64 limits, even though `fflate` 0.8.4 can now write ZIP64.
