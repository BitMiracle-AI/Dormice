# @dormice/cli

Command-line tool for [Dormice](https://github.com/BitMiracle-AI/Dormice)
daemons. Installs two names for the same binary: `dormice`, and `dor` for
people who type it all day.

## Install

Until the first npm release, use the `dor` binary installed by
[`install.sh`](../../deploy/install.sh) or build from a checkout.
From the repository root with Node.js 22 or later and pnpm:

```sh
pnpm install --frozen-lockfile
pnpm --filter @dormice/cli... build
node packages/cli/dist/main.js sandbox --help
```

For a local build, substitute `node packages/cli/dist/main.js` for `dor`
in the examples below.

## Connect

`dor` talks to the gateway — the fleet's one door — named by two
environment variables (it complains by name if one is missing):

```sh
export DORMICE_ENDPOINT=http://127.0.0.1:3677
export DORMICE_API_TOKEN=...
```

The gateway combines each node's list. `dor sandbox ls` reports missing
nodes on stderr and exits 1 if the result is incomplete.

## Commands

| Command | What it does |
| --- | --- |
| `dor doctor [--quick]` | Read-only host check: can this machine run the daemon? (Linux, Docker, gVisor, swap, …) |
| `dor sandbox acquire <key>` | Create or reopen a sandbox and report its ID and readiness |
| `dor sandbox meta <key> [key=value ...]` | Show or replace all labels. Use `--clear` to remove them all. |
| `dor sandbox ls` | List every sandbox and its lifecycle state |
| `dor sandbox exec <name> <cmd> [-t seconds]` | Run a command inside a sandbox (wakes it first); its exit code passes through |
| `dor sandbox push <name> <local> [remote]` | Copy a local file into the sandbox |
| `dor sandbox pull <name> <remote> [local]` | Copy a file out; no local path = raw bytes to stdout |
| `dor sandbox rebuild <name>` | Swap the container, keep `/home/user` — next use starts on its template's current image (or the base image) |
| `dor sandbox meta <name> [key=value ...]` | Show the sandbox's labels, or replace them all (`--clear` removes them) |
| `dor sandbox destroy <name>` | Destroy the sandbox (idempotent) |
| `dor template add <name> <image>` / `ls` / `rm <name>` | Name Docker images as sandbox templates (fleet token only) |
| `dor apikey create <name> [--expires YYYY-MM-DD]` / `ls` / `disable` / `enable` / `revoke <name>` | Revocable API keys (fleet token only) |

[Load the service environment](../../website/content/docs/doctor.mdx) before running `dor doctor`.
`doctor` inspects the local host, never writes, and prints the fix for
anything it flags — the checks are the distilled lessons of running the
daemon on real machines.

## License

Apache-2.0
