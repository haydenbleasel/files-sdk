---
"files-sdk": patch
---

Keep the failure reason visible to the model in the OpenAI Agents tools (`createAgentsFileTools` and the `agents*` factories from `files-sdk/openai`) on `@openai/agents` 0.19 and later. From 0.19 the Agents SDK's default `errorFunction` answers every failed tool call with one fixed sentence and leaves the error out, so the model could no longer tell a missing key from a download over `maxBytes`, and had nothing to correct itself with. Each tool now sets its own `errorFunction`, which returns `An error occurred while running the tool. Error: FilesError: ...` on every supported version. On 0.18 and earlier the text is the same as before, minus the "Please try again." the Agents SDK itself dropped in 0.22.
