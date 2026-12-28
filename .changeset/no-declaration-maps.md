---
"files-sdk": patch
---

Stop publishing TypeScript declaration maps. They pointed at the `src/` folder, which isn't in the package, so editors couldn't follow them. The package has about 200 fewer files, and "Go to definition" still opens the type declarations.
