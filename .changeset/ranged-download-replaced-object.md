---
"files-sdk": patch
---

Send the whole new object when a file is replaced while a range of it is being served through the gateway (`files-sdk/api` and every framework binding). The gateway checks a `Range` request against `head()` and then reads the slice. When another version was written between the two, the client got new bytes under the old `ETag`, so a resumed download could join two versions of a file. It now gets a `200` with the new file and its own `ETag`.
