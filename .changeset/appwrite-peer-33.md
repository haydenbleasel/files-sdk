---
"files-sdk": patch
---

Accept `node-appwrite` 33 as a peer of the Appwrite adapter (`files-sdk/appwrite`), alongside 26 through 32. The Storage API the adapter calls is unchanged in 33: its breaking change is in the Account service, where `createSession()` and `updateRecoveryOTP()` take `tokenId` in place of `userId`.
