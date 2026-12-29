---
"files-sdk": patch
---

Withhold the provider's message when the gateway in `files-sdk/api` handles a `FilesError` whose code it doesn't know, which can happen when an app loads two versions of the SDK. The client already got a `Provider` error with a `500`, but the original message came with it. It now gets the same fixed message as any other `Provider` failure, and the router's `onError` receives the original error. The AI tools withhold the message too.
