import type { SignedFileLookup } from '@dormice/shared';
import type { AskNode, LookupAnswer, LookupQuery } from './ask';
import type { CacheEntry, NameCache } from './cache';
import {
  awaitingFirstConfig,
  awaitingFirstConfigWhy,
  confirmedDown,
  downReason,
  type Fleet,
  type NodeState,
} from './fleet';

/**
 * Where a sandbox is, adjudicated once for every face:
 *   one       exactly one node holds it — route there
 *   conflict  several nodes hold it — refused, never guessed about (an
 *             operator destroys one copy directly on its node)
 *   none      every node answered, none holds it — the name is new
 *   unsure    no node holds it as far as anyone answered, but a node did
 *             not answer, so "new" cannot be proven: a name that lives
 *             only on a silent node must not be built a second time
 *             elsewhere (design record #28: a 503 with Retry-After, the
 *             retry is the application's)
 */
export type Found =
  | { kind: 'one'; node: NodeState; id: string; name: string | null }
  | { kind: 'conflict'; nodes: Array<{ id: string; endpoint: string }> }
  | { kind: 'none' }
  | { kind: 'unsure'; silent: Array<{ nodeId: string; why: string }> };

export interface FinderLog {
  warn(obj: unknown, msg: string): void;
}

/**
 * Finds a sandbox by asking. The cache answers first; on a miss every
 * node in the fleet is asked in parallel (ask.ts), and exactly one
 * "yes" wins — the sandbox is wherever it says it is, whether or not some
 * other node was slow to say no. Down nodes are asked like any other:
 * the reading a node last reported says where NOT to place, never where
 * a sandbox is; a node that has missed its check-ins but still answers a
 * lookup still holds its sandboxes. The one exception is on by default
 * (DORMICE_GATEWAY_LOOKUP_SKIP_DOWN, issue 9 — one dead host must not
 * refuse every uncached name in the fleet): a node confirmed down — it
 * checked in once and has now been silent past two of its own intervals
 * (fleet.ts confirmedDown) — is skipped, judged as if the operator had
 * removed it; setting the flag false buys the opposite guarantee (a name
 * is never built a second time while a node that may hold it is silent)
 * at the price that outage paid. Each skip is warned with
 * the node and its reason, so the availability is never silent about
 * what it cost.
 */
export class Finder {
  constructor(
    private readonly fleet: Fleet,
    readonly cache: NameCache,
    private readonly ask: AskNode,
    private readonly log: FinderLog,
    options: { skipDown?: boolean } = {},
  ) {
    this.skipDown = options.skipDown === true;
  }

  private readonly skipDown: boolean;

  /**
   * `confirm`: a creator's cache hit is checked with the cached node before
   * it is trusted. For every other verb a stale entry costs one misrouted
   * request whose 404 evicts it (verify below); a create forwarded as a
   * wake to a node that no longer holds the name *builds* — the daemon's
   * acquire and E2B create are create-or-wake — on a node placement never
   * judged and never counted, and the daemon deletes rows on its own (an
   * E2B deadline kill is the scanner's routine, five minutes by default),
   * so every re-create of an expired name would pin to its first node
   * past every gate. One question to one node, by id so no name slot is
   * waited on; "absent" evicts and the fleet is asked afresh (found by
   * review, 2026-09-14).
   */
  byName(name: string, options: { confirm?: boolean } = {}): Promise<Found> {
    return this.find(
      this.cache.getByName(name),
      { name },
      options.confirm === true,
    );
  }

  byId(id: string): Promise<Found> {
    return this.find(this.cache.getById(id), { id }, false);
  }

  /**
   * One node's answer to one question — or, for a node whose last
   * check-in reported no configuration copy, the answer without the
   * question (fleet.ts awaitingFirstConfig): its port
   * is shut until its first bundle applies, so a dial there is refused at
   * the socket and would read as silence — a 503 to every caller of every
   * uncached name for as long as the node boots (left by the second cut's
   * review, 2026-09-14). Its reading says what it holds: nothing, and it
   * is a plain no; sandboxes, and it is silence in the operator's words —
   * they are there, and unreachable until its next check-in says the port
   * is open.
   */
  private askNode(node: NodeState, query: LookupQuery): Promise<LookupAnswer> {
    if (awaitingFirstConfig(node)) {
      const why = awaitingFirstConfigWhy(node);
      return Promise.resolve(
        why === null ? { kind: 'absent' } : { kind: 'silent', why },
      );
    }
    if (this.skipDown && confirmedDown(node, new Date())) {
      return Promise.resolve({
        kind: 'skipped',
        why: `confirmed down (${downReason(node, new Date())})`,
      });
    }
    return this.ask(node, query);
  }

  /**
   * The bare signed-URL form: the signature is the only identity the
   * request carries, and only the secret of the node that minted it reads
   * it — so there is no key to consult the cache by, every node is asked,
   * and the one whose live sandbox signed it says so (the node's
   * lookupSandbox, its signing.ts). What it answers is cached by id and
   * name like any other finding, for the sandbox's other faces.
   */
  bySignature(signed: SignedFileLookup): Promise<Found> {
    return this.find(undefined, { signed }, false);
  }

  private async find(
    cached: CacheEntry | undefined,
    query: LookupQuery,
    confirm: boolean,
  ): Promise<Found> {
    if (cached !== undefined) {
      const node = this.fleet.get(cached.nodeId);
      if (node === undefined) {
        // A node the operator removed while the entry was cached: the
        // entry is stale by definition, and the fleet is asked afresh.
        this.cache.evict(cached);
      } else if (!confirm) {
        return { kind: 'one', node, id: cached.id, name: cached.name };
      } else {
        const answer = await this.askNode(node, { id: cached.id });
        if (answer.kind === 'found') {
          return { kind: 'one', node, id: answer.id, name: answer.name };
        }
        if (answer.kind === 'silent') {
          // The one node that may hold it did not answer: not new, not
          // known to be there — the same refusal a silent stranger earns.
          const silent = [{ nodeId: node.id, why: answer.why }];
          this.log.warn(
            { query, silent },
            'lookup: the cached node did not confirm; the name cannot be treated as new',
          );
          return { kind: 'unsure', silent };
        }
        if (answer.kind === 'skipped') {
          // The one node that may hold it is confirmed down and the skip
          // rule is on: judged as if the operator had removed it — the
          // entry is stale by the same word removeNode is, and the fleet
          // is asked afresh (its live members answer; the down one is
          // skipped there too). What the node may still hold comes back
          // as a conflict when it checks in again, for an operator to
          // adjudicate — never as a silent overwrite.
          this.log.warn(
            { query, nodeId: node.id, why: answer.why },
            'lookup: the cached node is confirmed down; its entry is dropped and the name judged as if the node were removed',
          );
          this.cache.evict(cached);
        } else {
          // The node itself says the sandbox is gone: the entry was stale.
          this.cache.evict(cached);
        }
      }
    }
    const members = this.fleet.all();
    const answers = await Promise.all(
      members.map(async (node) => ({
        node,
        answer: await this.askNode(node, query),
      })),
    );
    const found = answers.flatMap(({ node, answer }) =>
      answer.kind === 'found' ? [{ node, answer }] : [],
    );
    const first = found[0];
    if (found.length === 1 && first !== undefined) {
      const entry = {
        id: first.answer.id,
        name: first.answer.name,
        nodeId: first.node.id,
      };
      this.cache.put(entry);
      return { kind: 'one', node: first.node, id: entry.id, name: entry.name };
    }
    if (found.length > 1) {
      // The endpoints ride along: two ids answering from one endpoint is
      // one daemon under two names, which verdict.ts diagnoses as such.
      return {
        kind: 'conflict',
        nodes: found
          .map((f) => ({ id: f.node.id, endpoint: f.node.endpoint }))
          .sort((x, y) => x.id.localeCompare(y.id)),
      };
    }
    const skipped = answers.flatMap(({ node, answer }) =>
      answer.kind === 'skipped'
        ? [{ nodeId: node.id, why: answer.why }]
        : [],
    );
    if (skipped.length > 0) {
      // The skip is an availability decision that spends the removed
      // node's names — the record of it belongs in the log, whatever the
      // lookup then concludes (a yes elsewhere, a silence, or new).
      this.log.warn(
        { query, skipped },
        'lookup: confirmed-down node(s) skipped; the name is judged without their answer',
      );
    }
    const silent = answers.flatMap(({ node, answer }) =>
      answer.kind === 'silent' ? [{ nodeId: node.id, why: answer.why }] : [],
    );
    if (silent.length > 0) {
      this.log.warn(
        { query, silent },
        'lookup: a node did not answer; a name it may hold cannot be treated as new',
      );
      return { kind: 'unsure', silent };
    }
    return { kind: 'none' };
  }

  /**
   * After a cached node answered 404 for a name: is the sandbox really
   * gone from it? A node's 404 is not "no such sandbox" by itself —
   * readFile answers 404 for a missing path too — so the node is asked
   * the one question that means exactly that, and only a plain "absent"
   * evicts. Silence keeps the entry: the node may be down, and its
   * sandboxes are still there. Off the request path (the 404 has already
   * been relayed); the next request for the name asks the fleet afresh.
   */
  async verify(entry: CacheEntry): Promise<void> {
    const node = this.fleet.get(entry.nodeId);
    if (node === undefined) {
      this.cache.evict(entry);
      return;
    }
    const answer = await this.askNode(node, { id: entry.id });
    if (answer.kind === 'absent') this.cache.evict(entry);
  }
}
