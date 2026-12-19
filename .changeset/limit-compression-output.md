---
"files-sdk": patch
---

`files-sdk/compression` now stops decompression when the output exceeds `maxDecompressedSize` and rejects larger original uploads. The default is 512 MiB. Set a higher byte limit before reading larger compressed objects.
