import {
  type AcquireResponse,
  type ApiKey,
  type ApplyUpgradeResponse,
  acquireResponseSchema,
  applyUpgradeResponseSchema,
  type CheckUpgradeResponse,
  type CreateApiKeyResponse,
  checkUpgradeResponseSchema,
  createApiKeyResponseSchema,
  DEFAULT_EXEC_TIMEOUT_SECONDS,
  type DestroySandboxResponse,
  destroySandboxResponseSchema,
  EXEC_END_GRACE_SECONDS,
  type ExecCommandResponse,
  type ExpandDiskResponse,
  execCommandResponseSchema,
  expandDiskResponseSchema,
  type GetConfigResponse,
  type GetFleetMetricsResponse,
  type GetFleetStateHistoryResponse,
  type GetHostMetricsHistoryResponse,
  type GetIngressResponse,
  type GetSandboxMetricsHistoryResponse,
  type GetUpgradeStatusResponse,
  getConfigResponseSchema,
  getFleetMetricsResponseSchema,
  getFleetStateHistoryResponseSchema,
  getHostMetricsHistoryResponseSchema,
  getIngressResponseSchema,
  getSandboxMetricsHistoryResponseSchema,
  getSandboxMetricsResponseSchema,
  getUpgradeStatusResponseSchema,
  type HostMetricsResponse,
  hostMetricsResponseSchema,
  type LifecyclePolicyOverride,
  type ListSandboxesResponse,
  type ListSandboxImagesResponse,
  type ListSandboxMetricsResponse,
  listApiKeysResponseSchema,
  listSandboxesResponseSchema,
  listSandboxImagesResponseSchema,
  listSandboxMetricsResponseSchema,
  listTemplatesResponseSchema,
  type RebuildSandboxResponse,
  type RegisterTemplateResponse,
  type RemoveTemplateResponse,
  type RevokeApiKeyResponse,
  readFileResponseSchema,
  readFilesResponseSchema,
  rebuildSandboxResponseSchema,
  registerTemplateResponseSchema,
  removeTemplateResponseSchema,
  revokeApiKeyResponseSchema,
  type SandboxMetadata,
  type SandboxMetricsSample,
  type SandboxMounts,
  type SandboxSpecOverride,
  type SetIngressResponse,
  type StageMountFilesResponse,
  setIngressResponseSchema,
  stageMountFilesResponseSchema,
  type Template,
  type UpdateApiKeyResponse,
  type UpdateMetadataResponse,
  type UpdateMountsResponse,
  type UpdatePolicyResponse,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
  type UpdateSpecResponse,
  type UpdateTemplateResponse,
  updateApiKeyResponseSchema,
  updateMetadataResponseSchema,
  updateMountsResponseSchema,
  updatePolicyResponseSchema,
  updateSettingsResponseSchema,
  updateSpecResponseSchema,
  updateTemplateResponseSchema,
  type WriteFileResponse,
  type WriteFilesResponse,
  writeFileResponseSchema,
  writeFilesResponseSchema,
} from '@dormice/shared';
import { Agent, fetch, type Response } from 'undici';

// The daemon answers an exec only when the command finishes, so response
// headers can be legitimately hours away — but a default dispatcher stops
// waiting for headers after 300s (measured 2026-07-09: every exec past five
// minutes died as `fetch failed`). This dispatcher switches undici's hidden
// clocks off; the AbortSignal in rpc() is the one deadline that counts.
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 });

export interface DormiceOptions {
  /** Base URL of the gateway, the fleet's door, e.g. `http://127.0.0.1:3677`. */
  endpoint: string;
  /** The fleet's DORMICE_API_TOKEN, or an API key minted at the gateway. */
  token: string;
  /**
   * Per-request timeout. Without one, a wedged daemon would hang the
   * caller forever. 30s covers the slowest honest answer (waking a stopped
   * sandbox takes seconds; restores return `restoring` immediately).
   */
  timeoutMs?: number;
}

export interface FileToWrite {
  /** Absolute, or relative to /home/user. */
  path: string;
  /** A string is written as its UTF-8 bytes; a Uint8Array is written as-is. */
  content: string | Uint8Array;
}

export interface ReadFileResult {
  /** The path as resolved inside the sandbox, always absolute. */
  path: string;
  /** The file's exact bytes. Text? `new TextDecoder().decode(content)`. */
  content: Uint8Array;
}

export interface ExecCommandOptions {
  /** In-container deadline; on expiry the command is SIGKILLed (exit 137). */
  timeoutSeconds?: number;
  /** Working directory inside the sandbox; defaults to /home/user. */
  cwd?: string;
  env?: Record<string, string>;
}

export interface AcquireSandboxOptions {
  /**
   * Lifecycle override applied when this acquire creates the sandbox;
   * an existing sandbox keeps its stored policy, but an invalid override
   * is still a 400.
   */
  policy?: LifecyclePolicyOverride;
  /**
   * Registered template to create the sandbox from; omitted means the
   * daemon's base image. Same rules as policy: creation-time only, and an
   * unknown name is a 400.
   */
  template?: string;
  /**
   * Labels stored when this acquire creates the sandbox. Same rules as
   * policy: creation-time only — relabel an existing sandbox through
   * updateMetadata.
   */
  metadata?: SandboxMetadata;
  /**
   * Per-sandbox resource spec applied when this acquire creates the
   * sandbox; omitted knobs follow the daemon's global defaults. Same rules
   * as policy: creation-time only — resize an existing sandbox through
   * updateSpec (CPU/memory) or expandDisk (disk).
   */
  spec?: SandboxSpecOverride;
  /**
   * Declared mounts stored when this acquire creates the sandbox: read-only
   * sources under /mnt/l0/<name> and the opt-in sessions write-through.
   * Only kinds and logical names travel — host paths are the daemon's
   * business. Creation-time only — redeclare through updateMounts. A daemon
   * that predates mounts drops the key silently; the response's
   * `sandbox.mounts` view is present exactly when the daemon understood it
   * (design §1.6), so a non-empty declaration answered without that view
   * throws DormiceUnsupportedError instead of resolving as if the mounts
   * were there. Calls without a declaration are unaffected.
   */
  mounts?: SandboxMounts;
}

/** A non-2xx answer from the daemon, carrying the HTTP status and the server's message. */
export class DormiceApiError extends Error {
  readonly status: number;
  /**
   * The error body as the daemon sent it, when it was a JSON object —
   * `message` and whatever else the verb names. stageMountFiles' 500 on a
   * failure mid-publish (or before it, with a refused cleanup) carries
   * `published` and `unpublished` there: the paths, as given, that hold
   * their new bytes and those that do not (StageMountFilesError).
   */
  readonly body: Record<string, unknown> | undefined;

  constructor(status: number, message: string, body?: Record<string, unknown>) {
    super(message);
    this.name = 'DormiceApiError';
    this.status = status;
    this.body = body;
  }
}

/**
 * The daemon answered, but without a capability the call relied on — it
 * predates the feature (review F4: an old node drops `mounts` silently and
 * answers 200). The sandbox the call acquired exists, without the feature;
 * `sandboxId` names it so the caller can release or keep it knowingly.
 */
export class DormiceUnsupportedError extends Error {
  readonly capability: string;
  readonly sandboxId: string;

  constructor(capability: string, sandboxId: string, message: string) {
    super(message);
    this.name = 'DormiceUnsupportedError';
    this.capability = capability;
    this.sandboxId = sandboxId;
  }
}

/** A declaration that asks for anything — `{}` and absent keys ask for nothing (the daemon stores NULL). */
function declaresMounts(mounts: SandboxMounts | undefined): boolean {
  return (mounts?.readonly?.length ?? 0) > 0 || mounts?.sessions === true;
}

export class Dormice {
  private readonly endpoint: string;
  private readonly token: string;
  private readonly timeoutMs: number;

  constructor(options: DormiceOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, '');
    this.token = options.token;
    this.timeoutMs = options.timeoutMs ?? 30_000;
  }

  /**
   * acquire(name): the platform's single entry point, idempotent — the
   * same name always comes back to the same sandbox, whatever state it was
   * in (names converge, they never error as duplicates); the response's
   * `created` flag says whether this call minted the sandbox or found it.
   * A `restoring` status means the sandbox is being pulled back from
   * the archive; poll until it flips to `ready`.
   */
  async acquireSandbox(
    name: string,
    options?: AcquireSandboxOptions,
  ): Promise<AcquireResponse> {
    const data = await this.rpc('acquireSandbox', {
      name,
      policy: options?.policy,
      template: options?.template,
      metadata: options?.metadata,
      spec: options?.spec,
      mounts: options?.mounts,
    });
    // Never trust the wire blindly: parsing against the shared schema makes
    // a version-skewed or misbehaving server fail loudly right here.
    const answer = acquireResponseSchema.parse(data);
    // Version skew the schema cannot see: `mounts` is optional on the
    // wire, and every daemon that understands declarations answers it on
    // every sandbox view (design §1.6). Its absence after a declaration
    // means the daemon dropped the key — loud, never a silent success.
    if (
      declaresMounts(options?.mounts) &&
      answer.sandbox.mounts === undefined
    ) {
      throw new DormiceUnsupportedError(
        'mounts',
        answer.sandbox.id,
        `the daemon answering acquireSandbox(${JSON.stringify(name)}) does not support declared mounts; sandbox ${answer.sandbox.id} was acquired without them`,
      );
    }
    return answer;
  }

  /**
   * Every sandbox with its current lifecycle state — `sandboxes`. Asked
   * of the gateway, the list is every node's concatenated, and `silent`
   * names any node it could not include (down, not listening yet, or too
   * slow), so a shorter list is never mistaken for the whole fleet; a
   * node's own answer carries no `silent`.
   */
  async listSandboxes(): Promise<ListSandboxesResponse> {
    const data = await this.rpc('listSandboxes', {});
    return listSandboxesResponseSchema.parse(data);
  }

  /**
   * One machine's own health in one snapshot: CPU, memory and swap (the
   * freeze mechanism's fuel), the data disk, its ledger aggregates, and
   * what its sparse sandbox disks nominally promise versus actually
   * occupy. Pure observation — never wakes a sandbox. Readings the
   * platform cannot produce come back null, never invented. At the
   * gateway `nodeId` names the machine (listNodes lists them); a fleet of
   * one needs none. The fleet's sums are getFleetMetrics.
   */
  async getHostMetrics(options?: {
    nodeId?: string;
  }): Promise<HostMetricsResponse> {
    const data = await this.rpc('getHostMetrics', {
      nodeId: options?.nodeId,
    });
    return hostMetricsResponseSchema.parse(data);
  }

  /**
   * One machine's sampled history, sliced by an optional ISO window
   * (default: the last 24 hours). Past 360 points the server buckets the
   * answer — `bucketSeconds` says how wide — keeping each field's worst
   * case (max usage, min available), so spikes survive. `peak` carries the
   * window's highest whole-machine CPU percentage from raw rows, immune to
   * bucketing. Nulls inside a point are honest platform gaps, and a window
   * the daemon was down for shows the gap. `nodeId` as in getHostMetrics.
   */
  async getHostMetricsHistory(options?: {
    nodeId?: string;
    start?: string;
    end?: string;
  }): Promise<GetHostMetricsHistoryResponse> {
    const data = await this.rpc('getHostMetricsHistory', {
      nodeId: options?.nodeId,
      start: options?.start,
      end: options?.end,
    });
    return getHostMetricsHistoryResponseSchema.parse(data);
  }

  /**
   * The fleet's figures that add up, from the nodes' last check-ins: how
   * many nodes there are, are reachable and have reported; the sandbox
   * census by state; the sandbox disks' bill. Answered by the gateway
   * from what it holds — no node is asked. `nodes.reported` says how many
   * nodes the sums cover; a node that has never checked in is not in
   * them.
   */
  async getFleetMetrics(): Promise<GetFleetMetricsResponse> {
    const data = await this.rpc('getFleetMetrics', {});
    return getFleetMetricsResponseSchema.parse(data);
  }

  /**
   * One sandbox's point-in-time resource reading (CPU, memory, disk).
   * Observation never wakes: a frozen sandbox is measured as it sleeps,
   * and with no running container (stopped, archived, restoring) the
   * sample is null. For the past, see getSandboxMetricsHistory.
   */
  async getSandboxMetrics(name: string): Promise<SandboxMetricsSample | null> {
    const data = await this.rpc('getSandboxMetrics', { name });
    return getSandboxMetricsResponseSchema.parse(data).sample;
  }

  /**
   * One sandbox's sampled history, sliced by an optional ISO window
   * (default: the last hour). Past 360 points the server buckets the
   * answer — `bucketSeconds` says how wide — and each bucket reports its
   * per-field maxima, so spikes survive. An unsampled window answers an
   * empty array, never an invented reading; a window the daemon was down
   * for shows the gap.
   */
  async getSandboxMetricsHistory(
    name: string,
    options?: { start?: string; end?: string },
  ): Promise<GetSandboxMetricsHistoryResponse> {
    const data = await this.rpc('getSandboxMetricsHistory', {
      name,
      start: options?.start,
      end: options?.end,
    });
    return getSandboxMetricsHistoryResponseSchema.parse(data);
  }

  /**
   * Fleet state counts over time (default window: the last 24 hours) —
   * how many sandboxes sat active/frozen/stopped/archived/restoring at
   * each moment, summed over every node; the gateway keeps this history,
   * one sample every 30 seconds by default. Bucketed points are whole raw samples
   * (byState always sums to total); `peak` carries the window's highest
   * active count from raw rows, immune to bucketing.
   */
  async getFleetStateHistory(options?: {
    start?: string;
    end?: string;
  }): Promise<GetFleetStateHistoryResponse> {
    const data = await this.rpc('getFleetStateHistory', {
      start: options?.start,
      end: options?.end,
    });
    return getFleetStateHistoryResponseSchema.parse(data);
  }

  /**
   * Every measurable sandbox's reading in one answer — `samples` — so a
   * view over N sandboxes costs one request instead of N. Presence means
   * measured: only physically running/paused sandboxes appear; colder
   * states are absent (getSandboxMetrics's null, expressed as absence).
   * `silent` as in listSandboxes.
   */
  async listSandboxMetrics(): Promise<ListSandboxMetricsResponse> {
    const data = await this.rpc('listSandboxMetrics', {});
    return listSandboxMetricsResponseSchema.parse(data);
  }

  /**
   * Every sandbox's image lineage in one answer — `images`: the image its
   * current shell was born from (`image`, null when no shell exists), the
   * image its next shell would boot (`nextImage`), and whether a rebuild
   * would change anything (`upgradable`). The window answering "which
   * sandboxes still run an old image?" after a template is re-registered.
   * `silent` as in listSandboxes.
   */
  async listSandboxImages(): Promise<ListSandboxImagesResponse> {
    const data = await this.rpc('listSandboxImages', {});
    return listSandboxImagesResponseSchema.parse(data);
  }

  /**
   * The daemon's effective configuration, read-only: every knob, the value
   * in force, and whether it came from the environment or a default.
   * Secrets are reported as present-or-absent only. `archive.enabled` is
   * the daemon's own adjudication of whether archiving is available.
   */
  async getConfig(): Promise<GetConfigResponse> {
    const data = await this.rpc('getConfig', {});
    return getConfigResponseSchema.parse(data);
  }

  /**
   * Rewrites the runtime settings — the operator knobs that live in the
   * daemon's ledger instead of its environment (capacity cap, what new
   * sandboxes get, the S3 archive store, the sandbox domain group). Every
   * provided group replaces that group whole; absent groups stay
   * untouched. Takes effect immediately, restarts nothing and wakes
   * nothing; existing sandboxes keep their own policy and disk size. The
   * s3 group is probed with a real write-read-delete round trip before
   * anything is saved, and clearing or moving it is refused while any
   * sandbox is archived. sandboxDomainAliases is the full alias list
   * (inbound-only domains; [] clears) and must stay consistent with
   * sandboxDomain in the post-patch state — swapping the canonical domain
   * is one call carrying both fields. Admin-only like the apiKey verbs:
   * this client must be authenticated with DORMICE_API_TOKEN itself — a
   * ledger key gets an honest 403. The read half rides on
   * getConfig().settings (which never carries the S3 keys back).
   */
  async updateSettings(
    patch: UpdateSettingsRequest,
  ): Promise<UpdateSettingsResponse> {
    const data = await this.rpc('updateSettings', patch);
    return updateSettingsResponseSchema.parse(data);
  }

  /**
   * Is a newer Dormice available for this daemon? Versions are git
   * commits (trunk-based, no tags yet): the commit baked into the running
   * build is compared against the origin's main, fetched through the
   * checkout's own remote. The answer is served from a short-lived
   * server-side cache; `force: true` is the "check now" button. A failed
   * check comes back as `checkError` with `check: null` — never invented
   * freshness.
   */
  async checkUpgrade(options?: {
    force?: boolean;
  }): Promise<CheckUpgradeResponse> {
    const data = await this.rpc('checkUpgrade', {
      force: options?.force,
    });
    return checkUpgradeResponseSchema.parse(data);
  }

  /**
   * The one-click upgrade: the daemon launches install.sh (re-running it
   * IS the upgrade) in a systemd transient unit that outlives the daemon's
   * own restart. Returns as soon as the unit started — watch it land with
   * getUpgradeStatus. 400 when one-click is unavailable (fake executor, no
   * git checkout, no systemd); 409 when an upgrade is already running.
   * Expect the daemon to restart near the end: in-flight execs, terminals
   * and watchers break, sandboxes and their disks are untouched.
   */
  async applyUpgrade(options?: {
    /** At the gateway: put a stuck node back in line — its tell is forgotten and the roll tells it again at its turn (400 on any other state, 409 while it is upgrading). Absent: upgrade the gateway's machine and roll the fleet. On a node the field is refused (400): a node upgrades only itself. */
    nodeId?: string;
  }): Promise<ApplyUpgradeResponse> {
    const data = await this.rpc('applyUpgrade', {
      ...(options?.nodeId === undefined ? {} : { nodeId: options.nodeId }),
    });
    return applyUpgradeResponseSchema.parse(data);
  }

  /**
   * The upgrade execution window: whether one-click is available at all,
   * whether the systemd unit is alive right now, the last run's report
   * (state, commits, error) as install.sh wrote it, and the log tail. A
   * run that died without reporting comes back as an honest failure.
   */
  async getUpgradeStatus(): Promise<GetUpgradeStatusResponse> {
    const data = await this.rpc('getUpgradeStatus', {});
    return getUpgradeStatusResponseSchema.parse(data);
  }

  /**
   * The daemon's managed front door (the reverse proxy in front of it):
   * whether one is managed at all, and every bound domain with live probes
   * — what each domain resolves to and whether the proxy serves a valid
   * certificate for it. Probes are measured at request time, never cached.
   */
  async getIngress(): Promise<GetIngressResponse> {
    const data = await this.rpc('getIngress', {});
    return getIngressResponseSchema.parse(data);
  }

  /**
   * Sets the full domain list on the daemon's front door (set semantics:
   * send the list you want, empty unbinds everything): the managed Caddy
   * config is rewritten and reloaded, and Caddy obtains each TLS
   * certificate on its own. Returns as soon as the proxy accepted the
   * config — poll getIngress to watch DNS and the certificates converge.
   * Refused (400) when the daemon manages no proxy.
   */
  async setIngress(domains: string[]): Promise<SetIngressResponse> {
    const data = await this.rpc('setIngress', { domains });
    return setIngressResponseSchema.parse(data);
  }

  /**
   * Swaps the sandbox's container while keeping its disk: /home/user is
   * untouched, and the next use builds a fresh container from the current
   * image of the sandbox's template (or the daemon's current base image) —
   * how an existing sandbox picks up new shared layers (anything outside
   * /home/user is reset). The sandbox is left `stopped`; the next acquire
   * or exec wakes it, paying one cold start. Unknown key: 404 — rebuild is
   * not a creator.
   */
  async rebuildSandbox(name: string): Promise<RebuildSandboxResponse> {
    const data = await this.rpc('rebuildSandbox', { name });
    return rebuildSandboxResponseSchema.parse(data);
  }

  /**
   * Updates the sandbox's lifecycle policy in place — the update verb
   * acquire deliberately is not. Patch semantics over the stored policy:
   * omitted fields keep their current values, `null` means "never take
   * that step" (e.g. `{stopAfterSeconds: null}` promotes a sandbox to a
   * never-stop resident agent). A pure ledger write: nothing is woken, and
   * the idle clock is not refreshed. Unknown key: 404 — not a creator.
   */
  async updatePolicy(
    name: string,
    policy: LifecyclePolicyOverride,
  ): Promise<UpdatePolicyResponse> {
    const data = await this.rpc('updatePolicy', { name, policy });
    return updatePolicyResponseSchema.parse(data);
  }

  /**
   * Updates the sandbox's CPU/memory spec in place — updatePolicy's
   * sibling. Patch semantics over the stored spec: omitted knobs keep
   * their current values, `null` pins a knob back to "follow the daemon's
   * global default". A pure ledger write: nothing is woken, and the idle
   * clock is not refreshed — the new limits are realized at the sandbox's
   * next cold wake, which swaps the shell (one cold start, disk
   * untouched). Disk is deliberately absent here: growing it is
   * synchronous physical work, expandDisk's job. Unknown key: 404.
   */
  async updateSpec(
    name: string,
    spec: { cpus?: number | null; memoryGb?: number | null },
  ): Promise<UpdateSpecResponse> {
    const data = await this.rpc('updateSpec', { name, spec });
    return updateSpecResponseSchema.parse(data);
  }

  /**
   * Replaces the sandbox's declared mounts — the whole declaration, not a
   * patch; `null` clears it. A pure ledger write like updateSpec: nothing
   * is woken, and the new binds are realized at the next cold wake, which
   * swaps the shell (disk untouched). Unknown key: 404; unknown dataset: 400.
   */
  async updateMounts(
    name: string,
    mounts: SandboxMounts | null,
  ): Promise<UpdateMountsResponse> {
    const data = await this.rpc('updateMounts', { name, mounts });
    return updateMountsResponseSchema.parse(data);
  }

  /**
   * Stages files into one declared private mount's host-side source; the
   * sandbox sees them read-only at /mnt/l0/<mount>/<path>. Never wakes the
   * sandbox. Paths are relative to the mount; a path that collides with a
   * directory (or runs through a file) is a 400, past the per-sandbox quota
   * a 413. A mount that is not declared private is a 400, as is a path
   * segment spelled like a staging temp (`.stage-<16 hex>.tmp`, reserved).
   * A host failure mid-publish — or before it, with a cleanup the host
   * refused — is a 500 whose DormiceApiError.body lists `published` and
   * `unpublished` paths; retrying the same batch whole converges — files
   * already holding their bytes are left alone and cost no quota, their
   * directories are synced again, and temps a failed cleanup left are
   * tried again for removal before the retry's quota check. Retrying just
   * the `unpublished` ones converges only when the published ones'
   * directories were synced — when that list is non-empty and the message
   * offers it: an empty list (a directory fsync failed after every file
   * was published), a failed directory fsync named in the message, or a
   * failure before publishing (no directory synced, so `published` there
   * means bytes in place, durability unconfirmed — r7) leaves the batch
   * whole as the one retry. A leftover the host
   * still refuses to remove keeps counting (413 at the quota's edge) until
   * it can be.
   */
  async stageMountFiles(
    name: string,
    mount: string,
    files: FileToWrite[],
  ): Promise<StageMountFilesResponse> {
    const data = await this.rpc('stageMountFiles', {
      name,
      mount,
      files: files.map((file) => ({
        path: file.path,
        contentBase64: Buffer.from(
          typeof file.content === 'string'
            ? new TextEncoder().encode(file.content)
            : file.content,
        ).toString('base64'),
      })),
    });
    return stageMountFilesResponseSchema.parse(data);
  }

  /**
   * Re-homes the sandbox onto another template — how a fleet created
   * before a template rename follows it (acquire deliberately ignores the
   * template field for existing sandboxes). `null` detaches back to the
   * daemon's base image. A pure ledger write: nothing is woken, and the
   * idle clock is not refreshed — the new template's image is realized at
   * the sandbox's next cold wake, which swaps the shell (one cold start,
   * disk untouched). Unknown template: 400. Unknown key: 404.
   */
  async updateTemplate(
    name: string,
    template: string | null,
  ): Promise<UpdateTemplateResponse> {
    const data = await this.rpc('updateTemplate', { name, template });
    return updateTemplateResponseSchema.parse(data);
  }

  /**
   * Grows the sandbox's disk to diskGb — the one sanctioned resize,
   * grow-only, synchronous: when the response returns the space exists
   * (online for a mounted disk, so running sandboxes keep running). A
   * request below the size in force is a 400; asking for the size already
   * in force is a no-op success. An archived sandbox moves ledger-only —
   * the restore opens its disk at the new size. Unknown key: 404.
   */
  async expandDisk(name: string, diskGb: number): Promise<ExpandDiskResponse> {
    const data = await this.rpc('expandDisk', { name, diskGb });
    return expandDiskResponseSchema.parse(data);
  }

  /**
   * Replaces the sandbox's label set in place — full replacement, `{}`
   * clears every label. A pure ledger write: nothing is woken, and the
   * idle clock is not refreshed. Unknown key: 404 — not a creator.
   */
  async updateMetadata(
    name: string,
    metadata: SandboxMetadata,
  ): Promise<UpdateMetadataResponse> {
    const data = await this.rpc('updateMetadata', { name, metadata });
    return updateMetadataResponseSchema.parse(data);
  }

  /**
   * Destroys the sandbox behind a name — container and disk are gone
   * for good. Idempotent like acquire: a key that has no sandbox is not an
   * error, the response just says `destroyed: false`.
   */
  async destroySandbox(name: string): Promise<DestroySandboxResponse> {
    const data = await this.rpc('destroySandbox', { name });
    return destroySandboxResponseSchema.parse(data);
  }

  /**
   * Names a Docker image on the daemon's host as a template. An upsert:
   * re-registering a name re-points it at the new image — how a template is
   * upgraded (existing sandboxes move on their next rebuildSandbox). The
   * image is not checked for existence; it may arrive after registration.
   */
  async registerTemplate(
    name: string,
    image: string,
  ): Promise<RegisterTemplateResponse> {
    const data = await this.rpc('registerTemplate', { name, image });
    return registerTemplateResponseSchema.parse(data);
  }

  /** Every registered template. */
  async listTemplates(): Promise<Template[]> {
    const data = await this.rpc('listTemplates', {});
    return listTemplatesResponseSchema.parse(data).templates;
  }

  /**
   * Removes a template's registration (never the image). Refused with a 409
   * while any sandbox still uses it; idempotent on an unknown name.
   */
  async removeTemplate(name: string): Promise<RemoveTemplateResponse> {
    const data = await this.rpc('removeTemplate', { name });
    return removeTemplateResponseSchema.parse(data);
  }

  /**
   * Mints an API key — a full-power peer of the daemon's env token that can
   * be revoked without touching the server. The returned `token` (64 hex
   * chars) is shown here EXACTLY ONCE: the daemon stores only its hash, so
   * no later call can retrieve it. Refused with a 409 while an active key
   * already answers to this name. Optional `expiresAt` (ISO) mints a TTL
   * key; omitted means never expires.
   *
   * The apiKey management verbs are admin-only: this client must be
   * authenticated with DORMICE_API_TOKEN itself — a ledger key gets an
   * honest 403 (keys cannot manage keys).
   */
  async createApiKey(
    name: string,
    options?: { expiresAt?: string },
  ): Promise<CreateApiKeyResponse> {
    const data = await this.rpc('createApiKey', {
      name,
      ...(options?.expiresAt !== undefined
        ? { expiresAt: options.expiresAt }
        : {}),
    });
    return createApiKeyResponseSchema.parse(data);
  }

  /** Every key ever minted, revoked ones included, newest first. No secrets. */
  async listApiKeys(): Promise<ApiKey[]> {
    const data = await this.rpc('listApiKeys', {});
    return listApiKeysResponseSchema.parse(data).apiKeys;
  }

  /**
   * Edits a live key in place, addressed by id (names are renameable — the
   * id is the stable handle). An absent field is untouched; `expiresAt:
   * null` clears to never-expires; `disabled` parks or resumes the key
   * reversibly (unlike revoke). 404 on an unknown id, 409 on a revoked row
   * or a name collision with a live key.
   */
  async updateApiKey(
    id: string,
    patch: { name?: string; expiresAt?: string | null; disabled?: boolean },
  ): Promise<UpdateApiKeyResponse> {
    const data = await this.rpc('updateApiKey', { id, ...patch });
    return updateApiKeyResponseSchema.parse(data);
  }

  /**
   * Revokes the key with this id — the credential stops working on the
   * very next request; the row stays listed as rotation history and the
   * name is freed. Idempotent: an unknown or already-revoked id answers
   * `revoked: false`.
   */
  async revokeApiKey(id: string): Promise<RevokeApiKeyResponse> {
    const data = await this.rpc('revokeApiKey', { id });
    return revokeApiKeyResponseSchema.parse(data);
  }

  /**
   * Runs a shell command inside the sandbox behind a name and returns
   * the buffered result: honest exit code (a nonzero exit is a result, not
   * an error), stdout/stderr capped at 1 MiB per stream. Wakes a cold
   * sandbox first, and counts as activity for the whole run — the idle
   * scanner never freezes a sandbox mid-command.
   */
  async execCommand(
    name: string,
    command: string,
    options?: ExecCommandOptions,
  ): Promise<ExecCommandResponse> {
    // Resolved client-side so the HTTP deadline below is always derived
    // from the same number the container enforces — the shared default,
    // not the client-wide timeoutMs, which would cut a long command short.
    const timeoutSeconds =
      options?.timeoutSeconds ?? DEFAULT_EXEC_TIMEOUT_SECONDS;
    const data = await this.rpc(
      'execCommand',
      {
        name,
        command,
        timeoutSeconds,
        cwd: options?.cwd,
        env: options?.env,
      },
      // The daemon answers by the command's timeout plus
      // EXEC_END_GRACE_SECONDS at the latest — a runtime that lost the
      // command's end included, when its answer is what says so. 30s more
      // covers the wake (seconds) and the round-trip.
      (timeoutSeconds + EXEC_END_GRACE_SECONDS + 30) * 1000,
    );
    return execCommandResponseSchema.parse(data);
  }

  /**
   * Writes a batch of files into the sandbox behind a name, waking a
   * cold sandbox first. Parents are created, existing files overwritten.
   * Per-file cap is 16 MiB — content travels as base64 inside JSON; a big
   * batch on a slow link may need a larger client `timeoutMs`.
   */
  async writeFiles(
    name: string,
    files: FileToWrite[],
  ): Promise<WriteFilesResponse> {
    const data = await this.rpc('writeFiles', {
      name,
      files: files.map((file) => ({
        path: file.path,
        contentBase64: Buffer.from(
          typeof file.content === 'string'
            ? new TextEncoder().encode(file.content)
            : file.content,
        ).toString('base64'),
      })),
    });
    return writeFilesResponseSchema.parse(data);
  }

  /**
   * Writes one file into the sandbox — the single-file form of writeFiles,
   * same rules (parents created, existing file overwritten, 16 MiB cap).
   */
  async writeFile(
    name: string,
    path: string,
    content: string | Uint8Array,
  ): Promise<WriteFileResponse> {
    const data = await this.rpc('writeFile', {
      name,
      path,
      contentBase64: Buffer.from(
        typeof content === 'string'
          ? new TextEncoder().encode(content)
          : content,
      ).toString('base64'),
    });
    return writeFileResponseSchema.parse(data);
  }

  /**
   * Reads one file's bytes out of the sandbox. A file over the 16 MiB cap
   * is refused by the daemon (413), never truncated.
   */
  async readFile(name: string, path: string): Promise<ReadFileResult> {
    const data = await this.rpc('readFile', { name, path });
    const parsed = readFileResponseSchema.parse(data);
    return {
      path: parsed.path,
      content: new Uint8Array(Buffer.from(parsed.contentBase64, 'base64')),
    };
  }

  /**
   * Reads a batch of files, all or nothing: one missing path fails the
   * whole call (404 naming it) — a caller that can tolerate absence asks
   * file by file. Files come back in request order; the batch total is
   * capped at 48 MiB by the daemon (413).
   */
  async readFiles(name: string, paths: string[]): Promise<ReadFileResult[]> {
    const data = await this.rpc('readFiles', { name, paths });
    return readFilesResponseSchema.parse(data).files.map((file) => ({
      path: file.path,
      content: new Uint8Array(Buffer.from(file.contentBase64, 'base64')),
    }));
  }

  /** Native API convention: every operation is POST /<method>, body in, body out. */
  private async rpc(
    method: string,
    body: unknown,
    timeoutMs = this.timeoutMs,
  ): Promise<unknown> {
    const response = await fetch(`${this.endpoint}/${method}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${this.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify(body),
      dispatcher,
      // Rejects with a TimeoutError — honestly not an API error, so it is
      // deliberately not wrapped in DormiceApiError.
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      const { message, body } = await errorOf(response);
      throw new DormiceApiError(response.status, message, body);
    }
    return response.json();
  }
}

async function errorOf(
  response: Response,
): Promise<{ message: string; body?: Record<string, unknown> }> {
  const statusLine = `${response.status} ${response.statusText}`;
  try {
    const data = (await response.json()) as unknown;
    if (typeof data === 'object' && data !== null && !Array.isArray(data)) {
      const body = data as Record<string, unknown>;
      const message =
        typeof body.message === 'string' ? body.message : statusLine;
      return { message, body };
    }
  } catch {
    // Non-JSON error body; fall through to the status line.
  }
  return { message: statusLine };
}
