---
"files-sdk": patch
---

Ignore a rejected promise from an async `onError` in the gateway (`files-sdk/api` and every framework binding), in `events()` from `files-sdk/events`, and in its `webhook()`. An `onError` that threw was already ignored. One that sent the error to a logging service and rejected, because that service was down, caused an unhandled rejection, which ends a Node process by default.
