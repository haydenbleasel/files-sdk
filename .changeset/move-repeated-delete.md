---
"files-sdk": patch
---

Resolve a retried `move()` on Appwrite when its delete went through but the response was lost. The retry deletes the source again, and Appwrite answers `NotFound` for a file it no longer has, so the move failed although the object had arrived. Custom adapters whose `delete` rejects for a missing key get the same fix.
