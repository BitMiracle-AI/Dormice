---
"@dormice/sdk": patch
"@dormice/cli": patch
---

A file transfer is no longer held to the deadline of a control call. With no `timeoutMs` named, `writeFile`, `writeFiles`, `readFile` and `readFiles` are given ten minutes where every call was given thirty seconds — a file near the 16 MiB cap could not cross a link slower than about 6 Mbit/s, and `dor sandbox push` and `pull`, which name no timeout, failed at the same point on every retry. A `timeoutMs` the caller names still bounds every call but a command, as before.
