import {
  compareListed,
  encodeListCursor,
  type ListedSandbox,
} from '@dormice/shared';

/**
 * One page of the E2B list across nodes. The cursor is the one the nodes
 * page by themselves — the last sandbox the previous page gave (shared
 * e2b-list.ts) — so the gateway hands the client's token to every node
 * as it came, and each answers what it holds after that sandbox. Nothing
 * is kept per node: a node that joined between two pages, and one that
 * was removed, need no rule of their own. (Until 2026-11-20 the cursor
 * was every node's offset at once, and a sandbox that ended between two
 * pages made the next one skip a live sandbox.)
 */

/** One node's page: what it answered after the cursor, and whether it said there was more after it (its own x-next-token). */
export interface NodePage<T> {
  items: T[];
  more: boolean;
}

export interface MergedPage<T> {
  items: T[];
  /** The next page's cursor, or null when every node is exhausted. */
  next: string | null;
}

/**
 * Every node's page in the list's one order, cut at `limit`. There is a
 * next page while a node sent what this page did not take, or said it
 * had more beyond the page it sent.
 */
export function mergePages<T extends ListedSandbox>(
  pages: NodePage<T>[],
  limit: number,
): MergedPage<T> {
  const all = pages.flatMap((page) => page.items).sort(compareListed);
  const items = all.slice(0, limit);
  const last = items.at(-1);
  const more = all.length > limit || pages.some((page) => page.more);
  return {
    items,
    next: more && last !== undefined ? encodeListCursor(last) : null,
  };
}
