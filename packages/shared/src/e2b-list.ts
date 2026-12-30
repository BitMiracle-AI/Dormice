/**
 * The E2B list's order and its cursor — one definition for the two doors
 * that page it (the node's own list, and the gateway's one page drawn
 * from every node's).
 *
 * The cursor names the last sandbox a page gave, and the next page is
 * what comes after it in the list's order. Until 2026-11-20 it was an
 * offset — "skip the first N" — and a list is not a still thing: a
 * sandbox ahead of the cursor that ended between two pages (a kill; or
 * nobody's act at all, the SDK's default timeout) moved every later one
 * up by one, and the next page began one too far. A sandbox alive from
 * before the first page until after the last was missing from the
 * listing, with a 200 — and one created meanwhile made a page repeat a
 * sandbox (found by a soak: 46 live sandboxes missed in 642 listings;
 * a fleet of one node did it the same).
 */
export interface ListedSandbox {
  sandboxID: string;
  startedAt: string;
}

/** Newest first, like the E2B dashboard; equal timestamps by id, so the order is total. */
export function compareListed(a: ListedSandbox, b: ListedSandbox): number {
  if (a.startedAt !== b.startedAt) return a.startedAt < b.startedAt ? 1 : -1;
  return a.sandboxID < b.sandboxID ? -1 : a.sandboxID > b.sandboxID ? 1 : 0;
}

/** The `x-next-token` after a page that ended with `last`. Opaque to the SDK, which hands it back verbatim. */
export function encodeListCursor(last: ListedSandbox): string {
  return `${last.startedAt}~${last.sandboxID}`;
}

/** The sandbox a token names, or null for anything this encoding did not make. */
export function decodeListCursor(token: string): ListedSandbox | null {
  const cut = token.indexOf('~');
  if (cut === -1) return null;
  const startedAt = token.slice(0, cut);
  const sandboxID = token.slice(cut + 1);
  if (sandboxID === '' || Number.isNaN(Date.parse(startedAt))) return null;
  return { startedAt, sandboxID };
}
