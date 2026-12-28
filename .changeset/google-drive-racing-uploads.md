---
"files-sdk": patch
---

Make concurrent uploads and copies to one new key on `files-sdk/google-drive` create a single file. Each looked for the key, found nothing and created its own file, because Drive lets several files carry the same key. From then on every call for the key failed with `Conflict`, `delete()` included. Writes to one key through the same adapter instance now wait for each other. Two processes can still race, which the docs now say.
