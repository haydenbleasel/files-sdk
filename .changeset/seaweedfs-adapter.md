---
"files-sdk": minor
---

Add a SeaweedFS adapter (`files-sdk/seaweedfs`), which talks to SeaweedFS's S3 gateway. `seaweedfs()` takes the gateway's `endpoint` and uses path-style addressing. Credentials fall back to `SEAWEEDFS_ACCESS_KEY_ID` / `SEAWEEDFS_SECRET_ACCESS_KEY`, and never to the AWS variables the server itself reads. Pass `client: "fetch"` to run without the AWS SDK, which is the default on Cloudflare Workers. SeaweedFS cleans keys like file paths, so a key with a leading slash, a `//`, a backslash or a dot segment throws `Invalid` instead of reaching a different object. Available to the CLI and MCP server as `--provider seaweedfs`.
