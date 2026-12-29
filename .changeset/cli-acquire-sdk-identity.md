---
"@dormice/cli": minor
"@dormice/sdk": patch
---

Use `dor sandbox acquire <name>` to create or reopen a sandbox. The CLI checks
exec timeouts, preserves the command exit status when an output pipe closes,
and trims API key names consistently. The SDK honors the explicit update ID,
exposes its declarations to older TypeScript resolvers, and encodes text
files directly to base64.
