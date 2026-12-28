---
"files-sdk": patch
---

Stop `files-sdk/box` from writing to files that were renamed or moved in Box. The adapter remembers the Box ID of each file and folder it has used, and an ID stays the same after a rename or a move. So an `upload()` to the old key replaced the renamed file's content and gave it its old name back, `delete()` removed it, and new files went into a folder that had been renamed. The adapter now checks that a remembered ID is still at the key's path before it uses it, which takes one extra request for the calls that don't already fetch the file.
