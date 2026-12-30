---
"@dormice/cli": patch
---

`dor doctor` gains a read-only mounts check: `DORMICE_MOUNTS_FILE` (default `/etc/dormice/mounts.json`) names host directories, each bound read-only into every new sandbox shell — a broken entry fails the birth by name, and doctor now reports an entry that does not resolve or is unreadable before the first birth trips over it.
