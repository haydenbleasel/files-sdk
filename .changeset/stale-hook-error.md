---
"files-sdk": patch
---

Keep a cancelled call's error out of `files.error` once `useFiles()` has started over. In React's StrictMode, a component that called `files.list()` (or any other verb) in an effect showed "Operation aborted" in development even though the list loaded, because the first mount's cancelled call reported its error after the second mount. The same happened in `files-sdk/react`, `files-sdk/vue`, and `files-sdk/svelte` when `files.abort()` was followed by `files.reset()`: the aborted call put back the error that `reset()` had cleared. The call itself still rejects, and an `abort()` without a `reset()` still sets `files.error`.
