---
"@dormice/shared": patch
"@dormice/sdk": patch
"@dormice/cli": patch
---

Two runtime dependencies have their minimum versions raised to the releases that answer the advisories open against the older ones: undici ^8.12.4 (`@dormice/sdk`), zod ^4.6.7 (`@dormice/shared`). The SDK README's quick start calls `destroySandbox`, the method that exists (it named `releaseSandbox`), and its method table says `name` where it said `userKey`; the CLI README no longer sends `dor sandbox ls` to the daemon's port — the gateway answers the list. `updatePolicy`'s documentation says what a stop named by the patch does to an archive threshold the patch does not name: it moves it, as at acquire — never-stop is never-archive. `@dormice/shared`'s comments no longer describe an activity feed and a missing archiver.
