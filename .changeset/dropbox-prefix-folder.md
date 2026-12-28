---
"files-sdk": patch
---

List only the folder a `prefix` points into on `files-sdk/dropbox`. A recursive `list({ prefix: "photos/2024/" })` read the whole tree under `rootFolderPath` and dropped the files that didn't match, so most pages came back short or empty and `listAll()` paged through every file in the account. It now starts at `photos/2024`. A prefix into a folder that doesn't exist returns no items.
