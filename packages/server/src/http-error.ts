/**
 * Marks an error as one this codebase made to be answered with. A
 * registered symbol, so the mark holds however many times this file is
 * loaded: the gateway takes it by its own subpath and again inside the
 * node's updater, and a bundler is free to give each its copy.
 */
const OURS = Symbol.for('dormice.http-error');

/**
 * An error that carries its HTTP status. Handlers throw it; the app's
 * global error handler turns it into the protocol's `{ message }` body
 * with this status code.
 */
export function httpError(
  statusCode: number,
  message: string,
): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode, [OURS]: true });
}

/**
 * The status an error leaves with: its own when the error was made to be
 * answered with — by a handler here (httpError), by Fastify refusing a
 * request (validation, a body too large: their codes begin FST_), or by
 * a plugin refusing one (the static files' 416 for a range past a file's
 * end: http-errors marks what is the client's to see `expose`) — and 500
 * for every other. Every other includes errors that carry a statusCode
 * of their own, which is somebody else's answer to us, not ours to our
 * caller: dockerode's is Docker's. Passed through, a wake dockerd
 * refused with 403 left as 403 — out of the 5xx log, the day it was
 * looked for there (Beijing, 2026-09-12) — and Docker's 404 for a
 * container left the E2B control plane as `code: 404`, which the SDK
 * reads as "no such sandbox" (found by review, 2026-11-17). The one
 * arbiter of every error handler, on every face, of the node and of the
 * gateway.
 *
 * One error that is nobody's answer carries a status all the same: a
 * request whose client cut its body mid-way. Fastify stamps 400 on the
 * stream's own error, which bears none of the three marks, so it leaves
 * as a 500 nobody receives and is logged as a failure.
 */
export function statusOf(error: unknown): number {
  const {
    statusCode,
    code,
    expose,
    [OURS]: ours,
  } = (error ?? {}) as {
    statusCode?: unknown;
    code?: unknown;
    expose?: unknown;
    [OURS]?: unknown;
  };
  const answerable =
    ours === true ||
    expose === true ||
    (typeof code === 'string' && code.startsWith('FST_'));
  return answerable && typeof statusCode === 'number' ? statusCode : 500;
}
