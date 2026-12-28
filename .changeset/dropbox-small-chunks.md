---
"files-sdk": patch
---

Speed up uploads on `files-sdk/dropbox` from a stream of many small chunks, such as the output of a compressor or an encoder. The adapter copied its whole queue of waiting chunks once per chunk, so the time grew with the square of their number and blocked the process meanwhile. A 9 MiB stream in 64-byte chunks took over 4 seconds.
