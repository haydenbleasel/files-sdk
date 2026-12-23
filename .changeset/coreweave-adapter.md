---
"files-sdk": minor
---

Add a CoreWeave adapter (`files-sdk/coreweave`) for CoreWeave AI Object Storage. `coreweave()` wraps the `s3()` adapter, signs with the bucket's Availability Zone as its `region`, and reads credentials from `COREWEAVE_ACCESS_KEY_ID` / `COREWEAVE_SECRET_ACCESS_KEY`. Inside a CoreWeave cluster, pass `endpoint: "http://cwlota.com"` to read through its LOTA cache. Available to the CLI and MCP server as `--provider coreweave`.
