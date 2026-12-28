---
"files-sdk": patch
---

Stop the work of a request that an HTTP/2 client cancels, in the Node bindings: `files-sdk/express`, `files-sdk/koa`, `files-sdk/fastify`, `files-sdk/nestjs`, and `files-sdk/nitro` on Nitro 2. Over HTTP/1 a client that goes away closes its connection, which aborted the storage call it was waiting for. An HTTP/2 client cancels the one request and keeps the connection, and the bindings missed that, so a cancelled `list` or `search` ran to its end. The request's `signal` now aborts in both cases.
