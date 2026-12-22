---
"files-sdk": patch
---

The OpenAI Agents tools in `files-sdk/openai` now tell the model that its arguments don't match the tool's schema, with the code `Invalid`. Before, a malformed call was reported as `Provider: storage provider error`, so the model had no reason to correct it.
