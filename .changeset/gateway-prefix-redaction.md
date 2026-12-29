---
"files-sdk": patch
---

Keep the storage layout out of the refusals the `files-sdk/api` gateway sends. A message that names a file is rewritten to the key the client sent, but a key with a quote, a backslash, or a newline in it still showed the `keyPrefix` from `authorize`, and a `prefix` set on the `Files` instance was never removed. Neither prefix is shown now, for single, bulk, and upload requests alike.
