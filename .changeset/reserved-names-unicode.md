---
"files-sdk": patch
---

Reserved names are now protected against Unicode look-alikes. Some case-insensitive filesystems accept more than another case for a name: APFS and ext4 with casefold read `ſ` (U+017F) as `s`, ext4 with casefold and HFS+ skip invisible characters, and exFAT on macOS has a second character for `.`. The checks only converted names to lower case, which misses all of these.

- The `files-sdk/api` gateway refuses a key such as `.traſh/notes.txt` with `403`, as it already did for `.TRASH/notes.txt`. Before, a client allowed to `delete` but not `purge` could use it to remove another file from the trash, and the same went for the folders `versioning()` and `dedup()` keep.
- `files-sdk/fs` refuses a key such as `report.pdf.meta.jſon`, which could overwrite the content type, etag and metadata stored for `report.pdf`. `files-sdk/ftp` and `files-sdk/sftp` refuse the same spellings of their `.fls-part` staging files.
- `move()` in `files-sdk/ftp` and `files-sdk/sftp`, and `copy()` in `files-sdk/dropbox`, no longer risk deleting the source when the destination is another spelling of the same file.

Upgrade if your gateway or `fs` adapter takes keys from people you don't trust and stores files on one of those filesystems. S3 and other case-sensitive stores weren't affected.
