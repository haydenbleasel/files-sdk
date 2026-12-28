---
"files-sdk": patch
---

Limit how much `files-sdk/cache` holds for one key. Every new combination of `url()` options, and every new byte range with `"download"` caching on, added an entry to the key's record. Expired entries were never removed, and `maxEntries` counts keys, so a file read in many ranges could grow without a limit. A record now drops its expired entries whenever it gains one, and holds at most 100 URLs and 100 downloads, whose bytes add up to no more than `maxBytes`. The oldest go first.
