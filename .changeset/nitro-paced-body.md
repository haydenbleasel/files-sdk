---
"files-sdk": patch
---

Read a proxied download only as fast as the client takes it in `files-sdk/nitro` on h3 1 (Nitro 2 and Nuxt). h3 1 writes a response body without waiting for the connection, so one slow client made the server hold the whole file in memory, and a client that disconnected still had the rest of the file read from storage. A slow client now holds only a few chunks, and a disconnect stops the read. h3 2 already handled both.
