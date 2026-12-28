---
"files-sdk": patch
---

Delete a rejected upload for good when the gateway runs with `softDelete()` or `versioning()`. When `onUploadComplete` throws, or an upload turns out larger than allowed, the gateway (`files-sdk/api` and every framework binding) deletes the object. That delete went through the plugins like any other, so the refused file stayed in the trash or the version history. A client allowed to call `restoreTrashed` or `restoreVersion` on its own keys could put it back without `onUploadComplete` running again. The plugins now keep no copy of a rejected upload. Versions and trashed copies the key already had are left alone. Copies of uploads rejected before this release are still in storage, so purge the trash and review old versions if clients can restore them. If you used the trash to inspect rejected files, set `onRejected: "keep"` instead.
