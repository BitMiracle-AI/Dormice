---
"@dormice/cli": patch
"@dormice/shared": patch
---

`dor doctor` points at what is in force: the hint for a sandbox image without `inotifywait` now says to re-point the fleet's base image (the `DORMICE_BASE_IMAGE` in an env file is only a first-boot seed), and the sudo hint names the check by the title doctor prints. `@dormice/shared` gains the E2B list's order and cursor (`compareListed`, `encodeListCursor`, `decodeListCursor`), and a WebSocket handshake that declares a body is no longer taken for one by `isSandboxWebSocket`.
