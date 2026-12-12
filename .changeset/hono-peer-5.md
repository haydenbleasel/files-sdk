---
"files-sdk": patch
---

Accept `hono` 5 as a peer of the Hono binding (`files-sdk/hono`), alongside 4. The binding only forwards `c.req.raw` to the gateway, which is unchanged in 5. Two things to know when moving to 5: it is ESM-only and needs Node 22.12 or later, and the runtime adapters (`hono/bun`, `hono/cloudflare-workers`, `hono/vercel` and the rest) now live in their own `@hono/*` packages.
