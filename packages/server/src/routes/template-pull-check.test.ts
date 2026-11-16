import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import {
  isTrustFailure,
  PULL_PROBE_TIMEOUT_MS,
  probeRegistryManifest,
  registryProbeUrl,
} from './template-pull-check';

/**
 * A registry stand-in for the probe's one round: the handler sees every
 * request (method, path, query, the HEAD's accept header) and answers
 * from its script. HTTP on loopback — the probe's URL is fully formed,
 * which is exactly why it can be pointed here. The handler runs after
 * listen, so it may close over the returned `url` (a `let`, assigned
 * once the port exists).
 */
async function served(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: (path: string) => URL }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        server,
        url: (path: string) => new URL(`http://127.0.0.1:${port}${path}`),
      });
    });
  });
}

const open: Server[] = [];
afterEach(() => {
  for (const server of open.splice(0)) server.close();
});

describe('registryProbeUrl', () => {
  it('names the v2 manifest URL for the tag, latest when none is written', () => {
    const located = registryProbeUrl('ghcr.io/acme/svg:20260101');
    expect('verdict' in located).toBe(false);
    if (!('verdict' in located)) {
      expect(located.url.pathname).toBe('/v2/acme/svg/manifests/20260101');
      expect(located.repo).toBe('acme/svg');
    }
    const bare = registryProbeUrl('registry.example:5000/acme/img');
    if (!('verdict' in bare)) {
      expect(bare.url.pathname).toBe('/v2/acme/img/manifests/latest');
    }
  });

  it("refuses a digest-pinned reference before any network, in splitRepoTag's words", () => {
    const located = registryProbeUrl('ghcr.io/acme/svg@sha256:abc');
    expect('verdict' in located).toBe(true);
    if ('verdict' in located) {
      expect(located.verdict).toBe('refused');
      expect(located.why).toContain('digest');
    }
  });
});

describe('probeRegistryManifest', () => {
  it('a 200 manifest is ok — nothing stands between the wake and its pull', async () => {
    const { server, url } = await served((req, res) => {
      expect(req.method).toBe('HEAD');
      expect(req.headers.accept).toContain(
        'application/vnd.oci.image.index.v1+json',
      );
      res.writeHead(200);
      res.end();
    });
    open.push(server);
    expect(
      await probeRegistryManifest(url('/v2/acme/svg/manifests/1'), 'acme/svg'),
    ).toEqual({ verdict: 'ok' });
  });

  it('404 is refused: the manifest is not there, and a cold wake would learn the same', async () => {
    const { server, url } = await served((_req, res) => {
      res.writeHead(404);
      res.end('{"errors":[{"code":"MANIFEST_UNKNOWN"}]}');
    });
    open.push(server);
    const verdict = await probeRegistryManifest(
      url('/v2/acme/svg/manifests/9'),
      'acme/svg',
    );
    expect(verdict.verdict).toBe('refused');
    expect(verdict.why).toContain('404');
  });

  it('a public registry: 401, the anonymous dance, the retry lands — ok', async () => {
    let realm = '';
    let scope = '';
    const { server, url } = await served((req, res) => {
      if (req.url?.startsWith('/token')) {
        scope = req.url;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'anonymous-pull-token' }));
        return;
      }
      if (req.headers.authorization === 'Bearer anonymous-pull-token') {
        res.writeHead(200);
        res.end();
        return;
      }
      res.writeHead(401, {
        'www-authenticate': `Bearer realm="${realm}",service="SVC"`,
      });
      res.end();
    });
    open.push(server);
    realm = url('/token').toString();
    const verdict = await probeRegistryManifest(
      url('/v2/library/python/manifests/3.12'),
      'library/python',
    );
    expect(verdict).toEqual({ verdict: 'ok' });
    expect(scope).toContain(
      `scope=${encodeURIComponent('repository:library/python:pull')}`,
    );
    expect(scope).toContain('service=SVC');
  });

  it('a private gate: the dance runs, the retry is refused again — refused', async () => {
    let realm = '';
    let heads = 0;
    const { server, url } = await served((req, res) => {
      if (req.url?.startsWith('/token')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'worthless-here' }));
        return;
      }
      heads += 1;
      res.writeHead(401, {
        'www-authenticate': `Bearer realm="${realm}",service="SVC"`,
      });
      res.end();
    });
    open.push(server);
    realm = url('/token').toString();
    const verdict = await probeRegistryManifest(
      url('/v2/acme/private/manifests/1'),
      'acme/private',
    );
    expect(verdict.verdict).toBe('refused');
    // Two HEADs, not one: the first 401 alone is what a public registry
    // also answers — the refusal is the dance's second verdict.
    expect(heads).toBe(2);
  });

  it('401 with no Bearer challenge is refused — a gate that names no way in', async () => {
    const { server, url } = await served((_req, res) => {
      res.writeHead(401);
      res.end();
    });
    open.push(server);
    const verdict = await probeRegistryManifest(
      url('/v2/acme/svg/manifests/1'),
      'acme/svg',
    );
    expect(verdict.verdict).toBe('refused');
  });

  it('a 5xx registry is refused: the registry answered and the answer was no', async () => {
    const { server, url } = await served((_req, res) => {
      res.writeHead(503);
      res.end();
    });
    open.push(server);
    const verdict = await probeRegistryManifest(
      url('/v2/acme/svg/manifests/1'),
      'acme/svg',
    );
    expect(verdict.verdict).toBe('refused');
    expect(verdict.why).toContain('503');
  });

  it('a token endpoint that fails, offers nothing, or answers non-JSON is refused, not unreachable', async () => {
    for (const mode of ['500', 'empty-object', 'null-body', 'html']) {
      let realm = '';
      const { server, url } = await served((req, res) => {
        if (req.url?.startsWith('/token')) {
          if (mode === '500') {
            res.writeHead(500);
          } else if (mode === 'empty-object') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({}));
          } else if (mode === 'null-body') {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end('null');
          } else {
            res.writeHead(200, { 'content-type': 'text/html' });
            res.end(
              '<html>a fallback page the gate never meant to serve</html>',
            );
          }
          res.end();
          return;
        }
        res.writeHead(401, {
          'www-authenticate': `Bearer realm="${realm}",service="SVC"`,
        });
        res.end();
      });
      open.push(server);
      realm = url('/token').toString();
      const verdict = await probeRegistryManifest(
        url('/v2/x/y/manifests/1'),
        'x/y',
      );
      expect(verdict.verdict).toBe('refused');
      expect(verdict.why).toContain('token endpoint');
      if (mode === 'html') {
        expect(verdict.why).toContain('not a token grant');
      }
      if (mode === 'null-body') {
        expect(verdict.why).toContain('offered none');
      }
    }
  });

  it('no listener is unreachable — what the probe cannot reach, Docker could not either', async () => {
    const verdict = await probeRegistryManifest(
      new URL('http://127.0.0.1:1/v2/acme/svg/manifests/1'),
      'acme/svg',
    );
    expect(verdict.verdict).toBe('unreachable');
    expect(verdict.why).toBeDefined();
  });

  it('a socket cut mid-round is unreachable; the trust classifier is a narrower net', async () => {
    const { server, url } = await served((_req, res) => {
      res.socket?.destroy();
    });
    open.push(server);
    const verdict = await probeRegistryManifest(
      url('/v2/acme/svg/manifests/1'),
      'acme/svg',
    );
    expect(verdict.verdict).toBe('unreachable');
    // The TLS branch itself — what a self-signed or untrusted leaf reads
    // as — is ok-by-design, everything else stays a verdict:
    expect(isTrustFailure('UNABLE_TO_VERIFY_LEAF_SIGNATURE')).toBe(true);
    expect(isTrustFailure('DEPTH_ZERO_SELF_SIGNED_CERT')).toBe(true);
    expect(isTrustFailure('CERT_HAS_EXPIRED')).toBe(true);
    expect(isTrustFailure('ECONNRESET')).toBe(false);
    expect(isTrustFailure('ECONNREFUSED')).toBe(false);
    expect(isTrustFailure('ENOTFOUND')).toBe(false);
    expect(isTrustFailure('UND_ERR_CONNECT_TIMEOUT')).toBe(false);
  });

  it("the deadline is the probe's own, at eight seconds", () => {
    expect(PULL_PROBE_TIMEOUT_MS).toBe(8_000);
  });
});
