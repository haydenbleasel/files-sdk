---
"files-sdk": patch
---

The `files-sdk/api` gateway and the `files mcp` server now refuse search patterns that repeat a group with a choice in it, such as `^(?:.|..)+$`, `(a?b?)+` or the glob `+(jpg|jpeg)`, and long runs of optional or alternative parts. Nested repetition written with a code point escape, such as `(\u{61}+)+`, is now recognized too. Some of these could keep the server's CPU busy for minutes on a single key. Repeated groups whose alternatives each open with their own letter or digit, such as `(jpg|png)+`, still work, and patterns your own code passes to `files.search()` follow the same rules as before.
