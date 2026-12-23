---
"files-sdk": patch
---

The S3-compatible adapters no longer complete an explicit `accessKeyId` or `secretAccessKey` with the other half of a different key pair from the environment, which signed every request with a secret that didn't match its key. Passing one half now throws `Invalid` when the environment holds a different value for it. Passing only a key ID and keeping just its secret in the environment still works. This covers `files-sdk/akamai`, `alibaba`, `archil`, `backblaze-b2`, `digitalocean-spaces`, `exoscale`, `filebase`, `hetzner`, `ibm-cos`, `idrive-e2`, `minio`, `oracle-cloud`, `ovhcloud`, `r2`, `rustfs`, `s3-fetch`, `scaleway`, `storj`, `tencent`, `tigris`, `vultr`, `wasabi` and `yandex`.
