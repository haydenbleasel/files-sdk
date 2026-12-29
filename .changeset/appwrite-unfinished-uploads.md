---
"files-sdk": patch
---

Replace what an unfinished upload left behind on `files-sdk/appwrite`. After an upload over 5 MiB failed partway, uploading or copying to the same key added the new bytes to the old ones: the call succeeded, but the file couldn't be downloaded or mixed old and new content. The leftover is now deleted and the upload starts clean, with or without `control`. Resuming an upload whose earlier chunks were deleted or replaced in the meantime throws `Conflict` instead of finishing a broken file.
