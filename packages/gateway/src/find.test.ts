import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  type AskNode,
  httpAskNode,
  LOOKUP_TIMEOUT_MS,
  type LookupAnswer,
  type LookupQuery,
} from './ask';
import { NameCache } from './cache';
import { migrateDb, openDb } from './db/db';
import { nodes } from './db/schema';
import { Finder } from './find';
import { Fleet } from './fleet';
import { checkInOf } from './testing';

const MIGRATIONS = fileURLToPath(new URL('../drizzle', import.meta.url));
const TOKEN = 'shared-token-shared-token-shared-token';
const NOW = new Date('2026-09-14T12:00:00.000Z');

function fleetOf(...ids: string[]) {
  const db = openDb(':memory:');
  migrateDb(db, MIGRATIONS);
  const fleet = new Fleet(db);
  for (const id of ids) fleet.checkIn(checkInOf(id, `http://${id}:80`), NOW);
  return fleet;
}

const silentLog = { warn: () => {} };

/** An asker scripted per node: what each node says to any question, and how often it was asked. */
function scripted(script: Record<string, LookupAnswer>) {
  const asked: string[] = [];
  const ask: AskNode = async (node) => {
    asked.push(node.id);
    return script[node.id] ?? { kind: 'absent' };
  };
  return { ask, asked };
}

describe('Finder', () => {
  it('asks every node in parallel; exactly one yes wins and is cached by name and id', async () => {
    const fleet = fleetOf('a', 'b', 'c');
    const { ask, asked } = scripted({
      b: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    });
    const cache = new NameCache();
    const finder = new Finder(fleet, cache, ask, silentLog);
    const found = await finder.byName('alice');
    expect(found).toMatchObject({ kind: 'one', id: 'sb-1', name: 'alice' });
    expect(found.kind === 'one' && found.node.id).toBe('b');
    expect(asked.sort()).toEqual(['a', 'b', 'c']);
    // The cache answers the next questions, by either handle, without a
    // single node asked.
    asked.length = 0;
    expect((await finder.byName('alice')).kind).toBe('one');
    expect((await finder.byId('sb-1')).kind).toBe('one');
    expect(asked).toEqual([]);
  });

  it('one yes wins even while another node is silent: the sandbox is where it says it is', async () => {
    const fleet = fleetOf('a', 'b');
    const { ask } = scripted({
      a: { kind: 'silent', why: 'ECONNREFUSED' },
      b: { kind: 'found', id: 'sb-1', name: 'alice', state: 'frozen' },
    });
    const found = await new Finder(
      fleet,
      new NameCache(),
      ask,
      silentLog,
    ).byName('alice');
    expect(found.kind === 'one' && found.node.id).toBe('b');
  });

  it('two yeses are a conflict naming both nodes, and nothing is cached', async () => {
    const fleet = fleetOf('a', 'b', 'c');
    const { ask } = scripted({
      c: { kind: 'found', id: 'sb-2', name: 'alice', state: 'active' },
      a: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    });
    const cache = new NameCache();
    const found = await new Finder(fleet, cache, ask, silentLog).byName(
      'alice',
    );
    expect(found).toEqual({
      kind: 'conflict',
      nodes: [
        { id: 'a', endpoint: 'http://a:80' },
        { id: 'c', endpoint: 'http://c:80' },
      ],
    });
    expect(cache.size).toBe(0);
  });

  it('two ids checked in from one endpoint answer twice for every name there: a conflict whose nodes share the endpoint', async () => {
    const fleet = fleetOf('a', 'b');
    // The node at a's address checks in again under a new id: a rename.
    fleet.checkIn(checkInOf('a-renamed', 'http://a:80'), NOW);
    const { ask } = scripted({
      a: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
      'a-renamed': {
        kind: 'found',
        id: 'sb-1',
        name: 'alice',
        state: 'active',
      },
    });
    const found = await new Finder(
      fleet,
      new NameCache(),
      ask,
      silentLog,
    ).byName('alice');
    expect(found).toEqual({
      kind: 'conflict',
      nodes: [
        { id: 'a', endpoint: 'http://a:80' },
        { id: 'a-renamed', endpoint: 'http://a:80' },
      ],
    });
  });

  it('every node says no: the name is new; a silent node among the noes: unsure, naming it', async () => {
    const fleet = fleetOf('a', 'b');
    expect(
      await new Finder(
        fleet,
        new NameCache(),
        scripted({}).ask,
        silentLog,
      ).byName('nobody'),
    ).toEqual({ kind: 'none' });
    const warned: unknown[] = [];
    const unsure = await new Finder(
      fleet,
      new NameCache(),
      scripted({ b: { kind: 'silent', why: 'timeout' } }).ask,
      { warn: (obj) => warned.push(obj) },
    ).byName('nobody');
    expect(unsure).toEqual({
      kind: 'unsure',
      silent: [{ nodeId: 'b', why: 'timeout' }],
    });
    expect(warned).toHaveLength(1);
  });

  it('by signature there is no cache to consult: every node is asked with the query as it came, the one yes is cached by id and name, and the next signed request asks again', async () => {
    const fleet = fleetOf('a', 'b');
    const cache = new NameCache();
    const queries: LookupQuery[] = [];
    const ask: AskNode = async (node, query) => {
      queries.push(query);
      return node.id === 'b'
        ? { kind: 'found', id: 'sb-9', name: 'signer', state: 'active' }
        : { kind: 'absent' };
    };
    const finder = new Finder(fleet, cache, ask, silentLog);
    const signed = {
      operation: 'read' as const,
      query: 'path=out.txt&signature=v1_abc',
    };
    const found = await finder.bySignature(signed);
    expect(found).toMatchObject({ kind: 'one', id: 'sb-9', name: 'signer' });
    expect(found.kind === 'one' && found.node.id).toBe('b');
    expect(queries).toEqual([{ signed }, { signed }]);
    expect(cache.getById('sb-9')?.nodeId).toBe('b');
    expect(cache.getByName('signer')?.id).toBe('sb-9');
    // The other faces now find it without asking; a signature is not a
    // key the cache holds, so a signed request is a round of questions.
    expect((await finder.byId('sb-9')).kind).toBe('one');
    expect(queries.length).toBe(2);
    await finder.bySignature(signed);
    expect(queries.length).toBe(4);
  });

  it('a node that reported no configuration copy is not dialled: empty, it is a no; holding sandboxes, it is silence saying so — after a restart too, from its row; a row that never checked in is asked', async () => {
    const db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    const fleet = new Fleet(db);
    fleet.checkIn(checkInOf('a', 'http://a:80'), NOW);
    // b is booting: checked in, holds no copy, its port is shut.
    fleet.checkIn(
      checkInOf('b', 'http://b:80', { configVersion: null, active: 0 }),
      NOW,
    );
    const { ask, asked } = scripted({});
    const finder = new Finder(fleet, new NameCache(), ask, silentLog);
    expect(await finder.byName('new-name')).toEqual({ kind: 'none' });
    expect(asked).toEqual(['a']);

    // The same node, but its ledger holds sandboxes (a node upgraded into
    // the fleet, waiting for its first bundle): unreachable, not absent.
    asked.length = 0;
    fleet.checkIn(
      checkInOf('b', 'http://b:80', { configVersion: null, active: 3 }),
      NOW,
    );
    const unsure = await finder.byName('new-name');
    expect(unsure).toMatchObject({
      kind: 'unsure',
      silent: [{ nodeId: 'b', why: expect.stringMatching(/not listening/) }],
    });
    expect(asked).toEqual(['a']);

    // A gateway restarted over the same rows judges b by what its row
    // kept — no copy, three sandboxes: still not dialled, still named —
    // and asks a row that never checked in (the import pre-creates one)
    // like any other node: nothing is known of it.
    asked.length = 0;
    db.insert(nodes)
      .values({ id: 'n', endpoint: 'http://n:80', addedAt: NOW.toISOString() })
      .run();
    const restarted = await new Finder(
      new Fleet(db),
      new NameCache(),
      ask,
      silentLog,
    ).byName('new-name');
    expect(restarted).toMatchObject({
      kind: 'unsure',
      silent: [{ nodeId: 'b', why: expect.stringMatching(/not listening/) }],
    });
    expect(asked.sort()).toEqual(['a', 'n']);
  });

  it('an empty fleet finds nothing and asks nobody', async () => {
    const { ask, asked } = scripted({});
    expect(
      await new Finder(fleetOf(), new NameCache(), ask, silentLog).byName('x'),
    ).toEqual({ kind: 'none' });
    expect(asked).toEqual([]);
  });

  it('a cached entry whose node was removed is dropped and the fleet asked afresh', async () => {
    const fleet = fleetOf('a', 'b');
    const { ask, asked } = scripted({
      a: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    });
    const cache = new NameCache();
    const finder = new Finder(fleet, cache, ask, silentLog);
    await finder.byName('alice');
    fleet.remove('a');
    asked.length = 0;
    expect(await finder.byName('alice')).toEqual({ kind: 'none' });
    expect(asked).toEqual(['b']);
    expect(cache.size).toBe(0);
  });

  it('verify: a node that says absent loses the entry; a silent node keeps it; a removed node loses it', async () => {
    const fleet = fleetOf('a', 'b');
    const script: Record<string, LookupAnswer> = {
      a: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    };
    const cache = new NameCache();
    const finder = new Finder(
      fleet,
      cache,
      async (node) => script[node.id] ?? { kind: 'absent' },
      silentLog,
    );
    await finder.byName('alice');
    const entry = { id: 'sb-1', name: 'alice', nodeId: 'a' };
    script.a = { kind: 'silent', why: 'timeout' };
    await finder.verify(entry);
    expect(cache.getByName('alice')).toEqual(entry);
    script.a = { kind: 'absent' };
    await finder.verify(entry);
    expect(cache.getByName('alice')).toBeUndefined();
    expect(cache.getById('sb-1')).toBeUndefined();

    cache.put(entry);
    fleet.remove('a');
    await finder.verify(entry);
    expect(cache.size).toBe(0);
  });

  // --- DORMICE_GATEWAY_LOOKUP_SKIP_DOWN (fleet.ts confirmedDown) ---

  it('skip down on: a node silent past two of its intervals is skipped, not dialled; the live noes alone still make the name new', async () => {
    const fleet = fleetOf('a', 'b'); // both checked in at NOW: confirmed down by the real clock
    fleet.checkIn(checkInOf('a', 'http://a:80'), new Date()); // a lives again
    const { ask, asked } = scripted({});
    const warned: unknown[] = [];
    const found = await new Finder(
      fleet,
      new NameCache(),
      ask,
      { warn: (obj) => warned.push(obj) },
      { skipDown: true },
    ).byName('nobody');
    expect(found).toEqual({ kind: 'none' });
    expect(asked).toEqual(['a']);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({
      skipped: [{ nodeId: 'b', why: expect.stringMatching(/confirmed down/) }],
    });
  });

  it('skip down on: a silent live node still refuses the name — a skip never outvotes a silence', async () => {
    const fleet = fleetOf('a', 'b');
    fleet.checkIn(checkInOf('a', 'http://a:80'), new Date());
    const { ask } = scripted({ a: { kind: 'silent', why: 'timeout' } });
    const unsure = await new Finder(
      fleet,
      new NameCache(),
      ask,
      silentLog,
      { skipDown: true },
    ).byName('nobody');
    expect(unsure).toMatchObject({
      kind: 'unsure',
      silent: [{ nodeId: 'a', why: 'timeout' }],
    });
  });

  it('skip down off (the default): a node confirmed down is still asked, and its silence is unsure — yesterday\'s behaviour', async () => {
    const fleet = fleetOf('a', 'b');
    const { ask, asked } = scripted({
      a: { kind: 'silent', why: 'timeout' },
    });
    const unsure = await new Finder(
      fleet,
      new NameCache(),
      ask,
      silentLog,
    ).byName('nobody');
    expect(unsure).toMatchObject({
      kind: 'unsure',
      silent: [{ nodeId: 'a', why: 'timeout' }],
    });
    expect(asked.sort()).toEqual(['a', 'b']);
  });

  it('skip down on: a row that never checked in is not confirmed down — asked like any other', async () => {
    const db = openDb(':memory:');
    migrateDb(db, MIGRATIONS);
    db.insert(nodes)
      .values({ id: 'n', endpoint: 'http://n:80', addedAt: NOW.toISOString() })
      .run();
    const { ask, asked } = scripted({
      n: { kind: 'silent', why: 'ECONNREFUSED' },
    });
    const unsure = await new Finder(
      new Fleet(db),
      new NameCache(),
      ask,
      silentLog,
      { skipDown: true },
    ).byName('nobody');
    expect(unsure).toMatchObject({
      kind: 'unsure',
      silent: [{ nodeId: 'n', why: 'ECONNREFUSED' }],
    });
    expect(asked).toEqual(['n']);
  });

  it('skip down on: a cached entry on a node confirmed down is dropped and the fleet asked afresh — the removal\'s word', async () => {
    const fleet = fleetOf('a', 'b');
    fleet.checkIn(checkInOf('a', 'http://a:80'), new Date());
    const { ask, asked } = scripted({
      a: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    });
    const cache = new NameCache();
    cache.put({ id: 'sb-1', name: 'alice', nodeId: 'b' }); // cached on the down node
    const found = await new Finder(
      fleet,
      cache,
      ask,
      silentLog,
      { skipDown: true },
    ).byName('alice', { confirm: true });
    expect(found.kind === 'one' && found.node.id).toBe('a');
    expect(asked).toEqual(['a']); // b was skipped, not dialled
    expect(cache.getByName('alice')?.nodeId).toBe('a');
  });

  it('skip down on: verify keeps the entry of a skipped node — only absence loses it', async () => {
    const fleet = fleetOf('a', 'b'); // both confirmed down; b skipped when asked
    const cache = new NameCache();
    const finder = new Finder(
      fleet,
      cache,
      scripted({}).ask,
      silentLog,
      { skipDown: true },
    );
    const entry = { id: 'sb-1', name: 'alice', nodeId: 'b' };
    cache.put(entry);
    await finder.verify(entry);
    expect(cache.getByName('alice')).toEqual(entry);
    expect(cache.getById('sb-1')).toEqual(entry);
  });

  it('skip down on: a node that checks in again is asked again — the skip lifts itself', async () => {
    const fleet = fleetOf('a', 'b');
    fleet.checkIn(checkInOf('b', 'http://b:80'), new Date()); // b lives again
    const { ask, asked } = scripted({
      b: { kind: 'found', id: 'sb-1', name: 'alice', state: 'active' },
    });
    const found = await new Finder(
      fleet,
      new NameCache(),
      ask,
      silentLog,
      { skipDown: true },
    ).byName('alice');
    expect(found.kind === 'one' && found.node.id).toBe('b');
    expect(asked).toEqual(['b']);
  });
});

describe('NameCache', () => {
  it('a name that moved to a new id drops the old id; an id that gained a name is reachable by both', () => {
    const cache = new NameCache();
    cache.put({ id: 'old', name: 'alice', nodeId: 'a' });
    cache.put({ id: 'new', name: 'alice', nodeId: 'b' });
    expect(cache.getById('old')).toBeUndefined();
    expect(cache.getByName('alice')?.nodeId).toBe('b');
    cache.put({ id: 'anon', name: null, nodeId: 'a' });
    cache.put({ id: 'anon', name: 'e2b-1', nodeId: 'a' });
    expect(cache.getByName('e2b-1')?.id).toBe('anon');
    expect(cache.size).toBe(2);
    expect(cache.evictNode('a')).toBe(1);
    expect(cache.getById('anon')).toBeUndefined();
    expect(cache.size).toBe(1);
  });
});

describe('httpAskNode', () => {
  const servers: http.Server[] = [];
  afterEach(async () => {
    await Promise.all(
      servers
        .splice(0)
        .map((s) => new Promise<void>((resolve) => s.close(() => resolve()))),
    );
  });

  async function node(
    handler: (
      body: unknown,
      headers: http.IncomingHttpHeaders,
    ) => { status: number; body: string },
  ) {
    const server = http.createServer((req, res) => {
      let text = '';
      req.on('data', (c) => {
        text += c;
      });
      req.on('end', () => {
        const answer = handler(JSON.parse(text), req.headers);
        res.writeHead(answer.status, { 'content-type': 'application/json' });
        res.end(answer.body);
      });
    });
    servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return {
      id: 'n',
      endpoint: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    };
  }

  it('posts the question under the fleet token and reads found / absent; a non-200 or a refused connection is silent with the reason', async () => {
    const seen: unknown[] = [];
    const yes = await node((body, headers) => {
      seen.push({ body, auth: headers.authorization });
      return {
        status: 200,
        body: JSON.stringify({
          found: true,
          sandbox: { id: 'sb-1', name: 'alice', state: 'active' },
        }),
      };
    });
    const ask = httpAskNode(TOKEN);
    expect(await ask(yes, { name: 'alice' })).toEqual({
      kind: 'found',
      id: 'sb-1',
      name: 'alice',
      state: 'active',
    });
    expect(seen).toEqual([
      { body: { name: 'alice' }, auth: `Bearer ${TOKEN}` },
    ]);
    const no = await node(() => ({
      status: 200,
      body: JSON.stringify({ found: false }),
    }));
    expect(await ask(no, { id: 'x' })).toEqual({ kind: 'absent' });
    const refusing = await node(() => ({
      status: 401,
      body: '{"message":"missing or invalid API token"}',
    }));
    expect(await ask(refusing, { id: 'x' })).toMatchObject({
      kind: 'silent',
      why: expect.stringMatching(/answered 401/),
    });
    // A port nobody listens on any more: the OS hands one out and it is
    // released before the question is asked. (Not port 9 — fetch refuses
    // the Fetch standard's "bad ports" without dialling.)
    const released = http.createServer();
    await new Promise<void>((r) => released.listen(0, '127.0.0.1', r));
    const port = (released.address() as AddressInfo).port;
    await new Promise<void>((r) => released.close(() => r()));
    expect(
      await ask(
        { id: 'gone', endpoint: `http://127.0.0.1:${port}` },
        { id: 'x' },
      ),
    ).toMatchObject({ kind: 'silent', why: 'ECONNREFUSED' });
  });

  it('a node whose host swallows the connection is silent after the two seconds, not after a connect timeout — and the why is a word, not a number', async () => {
    // 192.0.2.1 (TEST-NET-1) is routed nowhere: the SYN is dropped, the
    // connect hangs. Where a network refuses it outright instead
    // (ENETUNREACH), the answer is immediate and the assertion still holds.
    const started = Date.now();
    const answer = await httpAskNode(TOKEN)(
      { id: 'hole', endpoint: 'http://192.0.2.1:80' },
      { id: 'x' },
    );
    expect(Date.now() - started).toBeLessThan(LOOKUP_TIMEOUT_MS + 1_500);
    expect(answer.kind).toBe('silent');
    expect(answer.kind === 'silent' && typeof answer.why).toBe('string');
    expect(answer.kind === 'silent' && answer.why).not.toMatch(/^\d+$/);
  }, 15_000);
});
