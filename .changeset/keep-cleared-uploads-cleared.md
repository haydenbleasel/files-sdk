---
"files-sdk": patch
---

`reset()` in the `useFiles()` bindings (`files-sdk/react`, `files-sdk/vue` and `files-sdk/svelte`) now removes finished files of a bulk upload for good. They used to reappear in `uploads` as soon as another file in the same batch reported progress.
