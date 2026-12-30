# @dormice/cli

Command-line tool for [Dormice](https://github.com/BitMiracle-AI/Dormice)
daemons. Installs two names for the same binary: `dormice`, and `dor` for
people who type it all day.

## Install

```sh
npm install -g @dormice/cli
```

## Connect

`dor` talks to the gateway — the fleet's one door — named by two
environment variables (it complains by name if one is missing):

```sh
export DORMICE_ENDPOINT=http://127.0.0.1:3677
export DORMICE_API_TOKEN=...
```

## Commands

| Command | What it does |
| --- | --- |
| `dor doctor [--quick]` | Read-only host check: can this machine run the daemon? (Linux, Docker, gVisor, swap, …) |
| `dor sandbox ls` | List every sandbox and its lifecycle state |
| `dor sandbox exec <name> <cmd> [-t seconds]` | Run a command inside a sandbox (wakes it first); its exit code passes through |
| `dor sandbox push <name> <local> [remote]` | Copy a local file into the sandbox |
| `dor sandbox pull <name> <remote> [local]` | Copy a file out; no local path = raw bytes to stdout |
| `dor sandbox rebuild <name>` | Swap the container, keep `/home/user` — next use starts on its template's current image (or the base image) |
| `dor sandbox meta <name> [key=value ...]` | Show the sandbox's labels, or replace them all (`--clear` removes them) |
| `dor sandbox destroy <name>` | Destroy the sandbox (idempotent) |
| `dor template add <name> <image>` / `ls` / `rm <name>` | Name Docker images as sandbox templates (fleet token only) |
| `dor apikey create <name> [--expires YYYY-MM-DD]` / `ls` / `disable` / `enable` / `revoke <name>` | Revocable API keys (fleet token only) |

`doctor` inspects the local host, never writes, and prints the fix for
anything it flags — the checks are the distilled lessons of running the
daemon on real machines.

## License

Apache-2.0
