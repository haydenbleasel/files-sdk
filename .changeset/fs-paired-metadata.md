---
"files-sdk": patch
---

`files-sdk/fs` no longer returns one upload's body with another upload's metadata. A read that landed in the middle of an overwrite could mix the two, and two processes writing the same key could leave them mixed for good. Writes now take a short lock per key that other processes respect, and reads check that both files belong together. A body downloaded with `as: "stream"` also stays the version you asked for when the key is overwritten before you read it. Existing files need no migration. If several processes share a folder, upgrade all of them.
