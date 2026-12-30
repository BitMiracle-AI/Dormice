/**
 * The real credential is the httpOnly session cookie — page code can never
 * read it, which is the point (XSS cannot steal it). This localStorage flag
 * is a worthless-to-attackers hint that a session probably exists, so the
 * router guard can skip rendering protected pages without a network round
 * trip. The daemon never sees it; the 401 interceptor in api.ts is the
 * actual arbiter of session validity.
 */
const MARKER_KEY = 'dormice.console.signed-in';

export function hasSessionMarker(): boolean {
  return localStorage.getItem(MARKER_KEY) !== null;
}

export function setSessionMarker(): void {
  localStorage.setItem(MARKER_KEY, '1');
}

export function clearSessionMarker(): void {
  localStorage.removeItem(MARKER_KEY);
}

/**
 * Where a sign-in may send the browser: a path on this origin, or
 * nowhere. Judged by the parser the browser navigates with, not by how
 * the string begins — `/\host` and `/<tab>/host` begin with one slash and
 * are another site's address all the same (the parser reads a backslash
 * as a slash and drops tabs and newlines). Told apart by their first two
 * characters, such a link to this console sent the operator who had just
 * signed in to a page of its maker's choosing (found by review,
 * 2026-11-19).
 */
export function inAppPath(value: unknown, origin: string): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('/')) return undefined;
  try {
    return new URL(value, origin).origin === origin ? value : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the login route keeps of its query: `redirect`, judged — and
 * present even when refused, as `undefined`. The router lays a route's
 * validated search over the raw query, so a key the answer leaves out
 * keeps the value the link gave it.
 */
export function loginSearchOf(
  search: Record<string, unknown>,
  origin: string,
): { redirect: string | undefined } {
  return { redirect: inAppPath(search.redirect, origin) };
}

// The tab that sees a 401 redirects itself. Other tabs get a storage event,
// even when they are in the background with all query polling suspended.
export function onSessionCleared(redirect: () => void) {
  const onStorage = (event: StorageEvent) => {
    if (
      event.storageArea === localStorage &&
      (event.key === MARKER_KEY || event.key === null) &&
      !hasSessionMarker()
    ) {
      redirect();
    }
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}
