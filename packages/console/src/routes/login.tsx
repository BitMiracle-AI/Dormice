import { createFileRoute, redirect } from '@tanstack/react-router';
import { LoginPage } from '@/features/auth/pages/LoginPage';
import { hasSessionMarker, loginSearchOf } from '@/lib/session';

/**
 * Open-redirect protection for `?redirect=`: only a path on this origin
 * is honored (inAppPath is the judge); anything else is dropped, not
 * rejected — a broken deep link should not break signing in.
 *
 * Dropped means answered `undefined`, by name. The router lays what this
 * returns over the raw query, so a key left out of the answer is still
 * there, as it came: for as long as a refused value was answered with
 * `{}`, the page and the guard below went on reading whatever the link
 * said — another site, or a `javascript:` address that ran as this
 * console the moment its operator signed in (found in a browser,
 * 2026-11-20; no reading of this file showed it).
 */
export type LoginSearch = { redirect?: string };

export const Route = createFileRoute('/login')({
  validateSearch: (search): LoginSearch =>
    loginSearchOf(search, window.location.origin),
  // Reverse guard: someone who is (probably) signed in has no business on
  // the login page — send them to their target, or the sandbox list.
  beforeLoad: ({ search }) => {
    if (!hasSessionMarker()) return;
    if (search.redirect) throw redirect({ href: search.redirect });
    throw redirect({ to: '/' });
  },
  component: LoginPage,
});
