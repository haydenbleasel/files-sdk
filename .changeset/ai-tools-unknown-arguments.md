---
"files-sdk": patch
---

Refuse a tool call that has an argument the tool doesn't have in `files-sdk/ai-sdk` and `files-sdk/openai`. Unknown arguments were dropped without a word, so a model that sent `max_size` instead of `maxSize` to `signUploadUrl` got an upload URL with no size limit. The call now fails before anything runs, and the model gets the reason back like any other invalid argument.
