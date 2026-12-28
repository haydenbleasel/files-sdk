---
"files-sdk": patch
---

Release the bodies of an interrupted bulk stream download in `files-sdk/effect`. `files.download(keys, { as: "stream" })` takes no abort signal, so it runs on after its fiber is interrupted, by `Effect.timeout` for example. The bodies it then opened were neither read nor closed, and each kept a connection. After enough of them, later calls on the same client waited forever. They are now cancelled.
