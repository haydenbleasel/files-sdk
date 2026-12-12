---
"files-sdk": patch
---

Accept `ssh2-sftp-client` 13 as a peer of the SFTP adapter (`files-sdk/sftp`), alongside 12. Version 13 is ESM-only, needs Node 22.12 or later, and ships its own type declarations in place of `@types/ssh2-sftp-client`; the adapter's published types now resolve against either. Every adapter verb behaves the same on both versions. Two things to know when moving to 13: it reads its own `package.json` when it loads, so keep it external if you bundle your server, and it refuses a file name from the server that would resolve outside the target directory in `downloadDir()`, which the adapter never calls but code using the client from `files.raw` might.
