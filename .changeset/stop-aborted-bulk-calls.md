---
"files-sdk": patch
---

`useFiles()` in `files-sdk/react`, `files-sdk/vue` and `files-sdk/svelte` no longer carries on with a bulk download or a `listAll()` walk after it was stopped. Calling `abort()` and then `reset()`, or unmounting a React component, cancelled the request in flight, but the remaining keys or pages were still requested. Every call now stays bound to the signal it started with.
