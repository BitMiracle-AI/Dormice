# @dormice/sdk

TypeScript client for [Dormice](https://github.com/BitMiracle-AI/Dormice) — a self-hosted agent sandbox platform: one machine, sandboxes that live forever, idle costs nothing.

This is the native SDK. It talks to your own Dormice daemon over its RPC API; nothing here calls a hosted service.

## Install

Until the first npm release, build the SDK from the repository root
with Node.js 22 or later and the pinned pnpm version. The examples
workspace links to this build.

```sh
pnpm install --frozen-lockfile
pnpm --filter @dormice/sdk... build
cd examples
node --input-type=module -e "import { Dormice } from '@dormice/sdk'; console.log(Dormice.name)"
```

## Quick start

```ts
import { Dormice } from '@dormice/sdk';

const client = new Dormice({
  endpoint: 'http://127.0.0.1:3677', // the gateway, the fleet's door
  token: process.env.DORMICE_API_TOKEN!,
});

// acquire is idempotent: one key, one sandbox — created, woken or
// restored as needed. Call it as often as you like.
await client.acquireSandbox('my-agent');

const result = await client.execCommand('my-agent', 'echo hello');
console.log(result.stdout); // "hello\n"

await client.writeFiles('my-agent', [
  { path: 'notes.txt', content: 'kept on the sandbox disk' },
]);
const file = await client.readFile('my-agent', 'notes.txt');
console.log(new TextDecoder().decode(file.content));

await client.destroySandbox('my-agent'); // removes the sandbox and its disk
```

Idle sandboxes freeze (RAM squeezed out, ~50 ms wake), then stop (disk only);
`acquireSandbox` — or any command or file call — brings them back. The
lifecycle policy is set at creation: `freezeAfterSeconds`, `stopAfterSeconds`
(pass `null` for a resident agent that never cold-starts), `archiveAfterSeconds`.

## Methods

| Method | What it does |
| --- | --- |
| `acquireSandbox(userKey, { policy?, template? })` | Create or wake the sandbox behind a key (idempotent); both options apply only when this call creates it |
| `listSandboxes()` | `{ sandboxes, silent? }` — every sandbox with its current lifecycle state; at the gateway, every node's, `silent` naming a node it could not include |
| `execCommand(userKey, command, opts?)` | Run a shell command; buffered stdout/stderr and the real exit code |
| `writeFiles(userKey, files)` | Write files onto the sandbox disk (relative paths land under `/home/user`) |
| `readFile(userKey, path)` | Read a file back as bytes |
| `rebuildSandbox(userKey)` | Swap the container, keep `/home/user` — next use starts on the current image of its template (or the base image) |
| `destroySandbox(userKey)` | Destroy the sandbox (idempotent) |
| `registerTemplate(name, image)` | Name a Docker image on the host as a template (an upsert — re-register to upgrade) |
| `listTemplates()` | Every registered template |
| `updateTemplate(userKey, template)` | Change the template for the next cold wake, or pass `null` to return to the base image. The sandbox disk stays intact. |
| `removeTemplate(name)` | Remove a template's registration; refused (409) while sandboxes use it |
| `getHostMetrics({ nodeId? })` | One machine's snapshot: CPU, memory, swap, data disk, sandbox disks, ledger totals — at the gateway, `nodeId` names the machine |
| `getFleetMetrics()` | The fleet's sums from the nodes' check-ins: nodes total / reachable / reported, the sandbox census, the disks' bill |
| `getFleetStateHistory({ start?, end? })` | The fleet's census over time with the window's concurrency peak |

A non-zero exit code is a result, not an error. API failures throw
`DormiceApiError` carrying the HTTP status and the daemon's message.

## E2B compatibility

The daemon also speaks the E2B protocol: the official `e2b` package works
against it by changing two URLs. See the
[repository](https://github.com/BitMiracle-AI/Dormice) for details — this SDK
is the smaller, native alternative.

## License

Apache-2.0
