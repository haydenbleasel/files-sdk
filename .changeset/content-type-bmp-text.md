---
"files-sdk": patch
---

`contentType()` no longer mistakes text that starts with "BM" (such as a CSV with a `BMI` column) for a bitmap. Such uploads were stored as `image/bmp`, or refused with `onMismatch: "reject"`.
