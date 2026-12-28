---
"files-sdk": patch
---

Refuse a malformed `Host` or `X-Forwarded-Proto` header in the Node bindings: `files-sdk/express`, `files-sdk/koa`, `files-sdk/fastify`, `files-sdk/nestjs`, and `files-sdk/nitro` on Nitro 2. They build the URL the gateway sees from these headers without checking them, so a client could make a request to one route look like a request to another. If an app mounts more than one gateway with the same secret, an upload approved by one gateway could be written through another without its `authorize` being asked. An `authorize` hook or `files` factory that reads `req.url` could be misled in the same way. An app with a single gateway whose hooks don't read `req.url` was not affected. The scheme must now be `http` or `https` and the host a plain `host[:port]`, and any other request gets a `400`. A request with no `Host` still counts as `localhost`.
