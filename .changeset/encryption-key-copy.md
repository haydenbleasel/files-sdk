---
"files-sdk": patch
---

Copy a raw key when it's passed to `encryption()` in `files-sdk/encryption`. This is a security fix.

You're affected if you pass raw key bytes (a `Uint8Array`, `Buffer` or `ArrayBuffer`) and then clear or reuse that memory, for example with `key.fill(0)`. A `CryptoKey`, or bytes you leave alone, were always fine. The plugin read the bytes on the first upload or download instead of when it was created, so if they had changed by then, it used the changed bytes as the master key. After `fill(0)` that is a key of all zeros, which anyone can use to decrypt the objects. Reads in the same process used the same key, so nothing looked wrong.

Your key is now copied when you call `encryption()`, and clearing the buffer afterwards is safe.

Objects written with the changed bytes stay that way, and after this update they fail to decrypt with your real key ("wrong key or corrupted data"). To repair the ones sealed with a cleared buffer, download them through a separate instance whose plugin is `encryption(new Uint8Array(32))` (use your key's length), and upload them again through your normal instance. Treat their contents as if they had been stored unencrypted, and also delete copies you keep elsewhere, such as old versions. If the buffer was reused instead of cleared, the objects can only be read with the bytes it held at the first upload or download.
