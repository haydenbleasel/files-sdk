---
"files-sdk": patch
---

An empty `endpoint` (an unset variable passed as `""`, say) now falls back to the provider's own endpoint in every plain S3-compatible adapter. The ones that derive it from `region`, such as `files-sdk/wasabi` and `files-sdk/hetzner`, used to pass the empty string on.
