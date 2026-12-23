---
"files-sdk": minor
---

Add a Garage adapter (`files-sdk/garage`) for the self-hosted object store. `garage()` takes your server's `endpoint` and signs for the `garage` region, the one Garage's guides configure, with path-style addressing. Credentials fall back to `GARAGE_ACCESS_KEY_ID` / `GARAGE_SECRET_ACCESS_KEY`, then to the `GARAGE_DEFAULT_ACCESS_KEY` / `GARAGE_DEFAULT_SECRET_KEY` names the server reads. Pass `client: "fetch"` to run without the AWS SDK, which is the default on Cloudflare Workers. Garage drops a leading slash, so a key that starts with `/` throws `Invalid` instead of reaching a different object. Available to the CLI and MCP server as `--provider garage`.
