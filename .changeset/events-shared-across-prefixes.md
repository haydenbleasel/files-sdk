---
"files-sdk": patch
---

Refuse to install one `events()` plugin on two `Files` instances that share an adapter but have different `prefix`es. The second instance silently got the first one's `events`, so with a prefix per tenant its handlers received the other tenant's events and none of its own. Construction now throws `Invalid`, as it already did for two different adapters. Create one `events()` per instance.
