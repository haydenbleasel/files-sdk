---
"files-sdk": patch
---

Report a failing `dedupe` store to `events({ onError })` in `files-sdk/events`. When `has` or `add` threw, the error never reached `onError`. For events that nothing awaits (gateway uploads, the memory adapter and the `sdk` source) it was lost altogether, along with the event. It also stopped the delivery, so the events after it were never tried. Now `onError` gets the error with its event, the other events still run, and `dispatch()` and the webhook still fail so that the provider redelivers. The error no longer goes to `webhook({ onError })`.
