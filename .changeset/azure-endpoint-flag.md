---
"files-sdk": patch
---

The CLI's `--endpoint` flag, and `endpoint` in `files-sdk/loader`, now apply to `azure`. Before, they were ignored, so requests for Azurite or a sovereign cloud went to the public Azure endpoint.
