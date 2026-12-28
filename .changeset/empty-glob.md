---
"files-sdk": patch
---

Refuse an empty glob with an `Invalid` error. `files.search("")` threw a bare `TypeError` from the glob library, and through the gateway (`files-sdk/api`) it became a `500`, so a search box that searches as soon as it's cleared showed "internal server error". The gateway now answers `422` with a message that points to `"**"`, the pattern for every key. `files.events.on()` refuses an empty pattern the same way. An empty `substring` or `regex` pattern still matches every key.
