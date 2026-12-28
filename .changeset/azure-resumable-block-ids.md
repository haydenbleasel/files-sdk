---
"files-sdk": patch
---

Give every pause-able upload on `files-sdk/azure` its own block IDs. Two uploads to the same key used to stage blocks under the same IDs, so resuming one could commit blocks an abandoned or concurrent upload had staged and store a mix of the two files. When two run at once, the one that finishes second now fails, because Azure has dropped its blocks by then. The IDs are now also as long as the ones a streamed upload uses, so the two kinds of upload no longer make each other fail with "The specified blob or block content is invalid". Tokens saved by earlier versions still resume.
