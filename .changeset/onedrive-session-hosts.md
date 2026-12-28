---
"files-sdk": patch
---

Accept every upload session Microsoft Graph creates for `files-sdk/onedrive` and `files-sdk/sharepoint`. Uploads with a `control` failed with `Invalid`, "host is not trusted for resumable uploads", when Graph put the session on a host the adapter didn't list. That is the case for personal accounts on `microsoftpersonalcontent.com` and for the US government and China clouds. A new session now works on any HTTPS host Graph returns. The URL in a resume token is still checked against a list, which now includes these hosts.
