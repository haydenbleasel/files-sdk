---
"files-sdk": patch
---

Keep the bytes of JSON files on `files-sdk/appwrite`. The Appwrite SDK parses any response labelled as JSON, so `download()` returned an empty or wrong body for a `.json` file, `copy()` failed or wrote wrong bytes, and `move()` could then delete the original. These methods now read the file through Appwrite's `/view` endpoint, which doesn't label it as JSON. If a response is parsed anyway, the call throws and nothing is written or deleted.
