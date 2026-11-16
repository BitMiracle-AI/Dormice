import {
  namesRegistry,
  templatePullCheckRequestSchema,
  templatePullCheckResponseSchema,
} from '@dormice/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';

/**
 * One probe, two hops at most (a HEAD, an anonymous token GET, the HEAD
 * again): longer than a ledger read, short enough that the gateway's ask
 * of every node in parallel (PULL_CHECK_TIMEOUT_MS on its side) outlasts
 * it. `unreachable` is an honest verdict only under a deadline.
 */
export const PULL_PROBE_TIMEOUT_MS = 8_000;

/**
 * The manifest media types a pull's first hop negotiates, so a registry
 * that answers by content type answers this probe the same way.
 */
const MANIFEST_ACCEPT = [
  'application/vnd.docker.distribution.manifest.v2+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.oci.image.index.v1+json',
].join(', ');

type PullVerdict = {
  verdict: 'ok' | 'refused' | 'unreachable';
  why?: string;
};

/**
 * The probe's target from an image reference: the registry v2 manifest
 * URL for its tag, and the repository path the token dance's scope
 * names. A digest-pinned reference is refused before any network — the
 * fleet's images are named by tag (splitRepoTag's word), so a cold wake
 * would fail it before pulling; saying so here keeps the registration
 * the place the mistake surfaces.
 */
export function registryProbeUrl(
  image: string,
): { url: URL; repo: string } | PullVerdict {
  if (image.includes('@')) {
    return {
      verdict: 'refused',
      why: "pinned by digest — the fleet's images are named by tag (repository:tag), which the registry pull tags back under",
    };
  }
  const slash = image.indexOf('/');
  const host = image.slice(0, slash);
  const rest = image.slice(slash + 1);
  const colon = rest.lastIndexOf(':');
  const repo = colon === -1 ? rest : rest.slice(0, colon);
  const tag = colon === -1 ? 'latest' : rest.slice(colon + 1);
  return {
    url: new URL(`https://${host}/v2/${repo}/manifests/${tag}`),
    repo,
  };
}

/**
 * The transport's word for a failure, for the verdict's `why`: a system
 * code where there is one (ECONNREFUSED, ENOTFOUND, UND_ERR_CONNECT_
 * TIMEOUT), else the message. (Same shape as the gateway ask's causeOf;
 * not shared, because the transport is not.)
 */
function transportWhy(error: unknown): string {
  const e = error as { code?: unknown; message?: string; cause?: unknown };
  const cause = e.cause as { code?: unknown; message?: string } | undefined;
  if (typeof cause?.code === 'string') return cause.code;
  if (cause?.message !== undefined) return cause.message;
  if (typeof e.code === 'string') return e.code;
  return e.message ?? String(error);
}

/**
 * TLS handshake failures are `ok`, not a verdict: the daemon's trust
 * (an installed CA, an insecure-registries entry) decides what Docker
 * pulls, and the probe's own TLS stack knows nothing of it. Blocking on
 * it would refuse registrations that pull fine; the pull's own failure,
 * if it comes, is the cold wake's 502. Exported for the branch's exam.
 */
export function isTrustFailure(why: string): boolean {
  return /CERT|SSL|TLS|SIGNATURE/.test(why);
}

function httpWhy(status: number): string {
  return status === 404
    ? 'no such repository or tag at the registry (HTTP 404)'
    : `registry refused the manifest read (HTTP ${status})`;
}

/**
 * One registry round the way a cold wake's pull runs its first hop: a
 * v2 manifest HEAD with no credentials, and — when the registry answers
 * 401 with a Bearer challenge — the anonymous token dance's one GET,
 * the HEAD again under the token. Public registries (docker.io, ghcr.io
 * for public repos) answer the dance with a token that works; a private
 * gate comes back 401 again, and that — not the first 401, which a
 * public registry also gives — is the refusal. `url` is fully formed,
 * so tests can point the probe at a local stand-in.
 */
export async function probeRegistryManifest(
  url: URL,
  repo: string,
  timeoutMs = PULL_PROBE_TIMEOUT_MS,
): Promise<PullVerdict> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const head = () =>
    fetch(url, {
      method: 'HEAD',
      headers: { accept: MANIFEST_ACCEPT },
      signal: deadline,
    });
  try {
    const first = await head();
    if (first.ok) return { verdict: 'ok' };
    const challenge = first.headers.get('www-authenticate');
    const realm = challenge?.match(/Bearer\s+realm="([^"]+)"/)?.[1];
    if (first.status !== 401 && first.status !== 403) {
      return { verdict: 'refused', why: httpWhy(first.status) };
    }
    if (realm === undefined) {
      // A gate with no dance on offer: credentials it wants, none it names.
      return { verdict: 'refused', why: httpWhy(first.status) };
    }
    const service = challenge?.match(/service="([^"]+)"/)?.[1];
    const tokenUrl = new URL(realm);
    if (service !== undefined) tokenUrl.searchParams.set('service', service);
    tokenUrl.searchParams.set('scope', `repository:${repo}:pull`);
    tokenUrl.searchParams.set('client_id', 'dormice-pull-check');
    const tokenRes = await fetch(tokenUrl, { signal: deadline });
    if (!tokenRes.ok) {
      return {
        verdict: 'refused',
        why: `the registry demands credentials (HTTP ${first.status}, and its token endpoint answered ${tokenRes.status})`,
      };
    }
    // A 200 that is not a token grant (a fallback page, an HTML wall) is
    // the registry's own gate misbehaving — refused, not unreachable: the
    // endpoint answered, so sending an operator to check the network
    // would be the wrong page of the runbook.
    let granted: { token?: string; access_token?: string };
    try {
      granted = (await tokenRes.json()) as {
        token?: string;
        access_token?: string;
      };
    } catch {
      return {
        verdict: 'refused',
        why: `the registry demands credentials (HTTP ${first.status}, and its token endpoint answered ${tokenRes.status} with something that is not a token grant)`,
      };
    }
    // `?? {}` — a literal `null` body is valid JSON that parses without
    // throwing; destructuring it would throw into the transport catch and
    // misread the gate as unreachable. Folded into the offered-none branch.
    const { token, access_token: accessToken } = granted ?? {};
    const bearer = token ?? accessToken;
    if (bearer === undefined) {
      return {
        verdict: 'refused',
        why: `the registry demands credentials (HTTP ${first.status}, and its token endpoint offered none)`,
      };
    }
    const second = await fetch(url, {
      method: 'HEAD',
      headers: { accept: MANIFEST_ACCEPT, authorization: `Bearer ${bearer}` },
      signal: deadline,
    });
    return second.ok
      ? { verdict: 'ok' }
      : { verdict: 'refused', why: httpWhy(second.status) };
  } catch (err) {
    const why = transportWhy(err);
    if (isTrustFailure(why)) return { verdict: 'ok' };
    return { verdict: 'unreachable', why };
  }
}

export type TemplatePullCheckRoutesOptions = Record<string, never>;

/**
 * The gateway's third question on its own account (lookupSandbox,
 * templateUsers before it): would a template's image actually pull from
 * here? Asked of every node before the gateway accepts a registration
 * whose image names its own registry — that shape is pulled without the
 * fleet credential, so a private gate or a dead endpoint would turn
 * every cold wake into a bare error. No pull, no slot, no touch: one
 * HEAD to the registry and, at most, the anonymous token step.
 */
export const templatePullCheckRoutes: FastifyPluginAsyncZod<
  TemplatePullCheckRoutesOptions
> = async (app) => {
  app.post(
    '/templatePullCheck',
    {
      schema: {
        body: templatePullCheckRequestSchema,
        response: { 200: templatePullCheckResponseSchema },
      },
    },
    async (request) => {
      const { image } = request.body;
      // Bare references ride the fleet credential — nothing to probe.
      // The gateway asks only for registry-naming ones; this is the
      // verb's own answer for any other caller.
      if (!namesRegistry(image)) return { verdict: 'ok' } as const;
      const located = registryProbeUrl(image);
      if ('verdict' in located) return located;
      return probeRegistryManifest(located.url, located.repo);
    },
  );
};
