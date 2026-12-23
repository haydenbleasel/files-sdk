---
"files-sdk": minor
---

Add a Nebius adapter (`files-sdk/nebius`) for Nebius Object Storage. `nebius()` wraps the `s3()` adapter, derives the endpoint from the region ID (`https://storage.<region>.nebius.cloud`), and reads credentials from `NEBIUS_ACCESS_KEY_ID` / `NEBIUS_SECRET_ACCESS_KEY`. Available to the CLI and MCP server as `--provider nebius`.
