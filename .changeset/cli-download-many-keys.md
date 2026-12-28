---
"files-sdk": patch
---

Fix `files download --out-dir` with more keys than the provider's client has connections. The command opened every body before it wrote the first one, and an unread body holds its connection. On `s3` and the other adapters that use the AWS SDK, which opens 50 at most, 51 keys larger than about 100 KB ended the command with no file written and nothing on stdout. Each key is now written as soon as it's downloaded, up to `--concurrency` at a time. Failures in `errors` are now listed in the order of the keys, and the exit code follows the first of them.
