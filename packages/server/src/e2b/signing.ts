import { createHash, timingSafeEqual } from 'node:crypto';
import type { Db } from '../db/db';
import {
  findById,
  listSignerCandidates,
  type SignerCandidate,
} from '../db/ledger';
import type { SandboxRow } from '../db/schema';
import { E2bError, mintEnvdToken } from './protocol';
import { e2bView } from './view';

/**
 * The E2B file-URL signature, pinned against both ends of the official
 * implementation (the SDK's getSignature and real envd's auth.go):
 *
 *   "v1_" + base64( sha256( path:operation:username:token[:expiration] ) )
 *
 * — standard base64 alphabet, '=' padding stripped. `path` and `username`
 * are empty strings when absent (the SDK omits both by default against an
 * envd >= 0.4.0, which we report); `expiration` is an absolute unix-seconds
 * timestamp, present in the material exactly when the URL carries
 * `signature_expiration`. The token is the sandbox's envd access token.
 */
export type SigningOperation = 'read' | 'write';

export interface SignatureMaterial {
  path: string;
  operation: SigningOperation;
  username: string;
  expirationUnix?: number;
}

export function fileSignature(
  envdAccessToken: string,
  m: SignatureMaterial,
): string {
  const parts = [m.path, m.operation, m.username, envdAccessToken];
  if (m.expirationUnix !== undefined) parts.push(String(m.expirationUnix));
  const digest = createHash('sha256')
    .update(parts.join(':'), 'utf8')
    .digest('base64');
  return `v1_${digest.replace(/=+$/, '')}`;
}

/**
 * Every signature is this long: "v1_" and the 43 characters a SHA-256
 * digest is in unpadded base64.
 */
const SIGNATURE_BYTES = 46;

/**
 * The presented signature as the bytes to compare, or null when it is not
 * the length every signature is — such a one matches no sandbox, and
 * nobody needs asking.
 */
function signatureBytes(presented: string): Buffer | null {
  const bytes = Buffer.from(presented, 'utf8');
  return bytes.length === SIGNATURE_BYTES ? bytes : null;
}

/** Constant-time: does `presented` match what this token would sign? */
function matchesToken(
  token: string,
  material: SignatureMaterial,
  presented: Buffer,
): boolean {
  return timingSafeEqual(
    Buffer.from(fileSignature(token, material), 'utf8'),
    presented,
  );
}

/**
 * Which sandbox does this signature speak for? A signed URL arrives bare —
 * no headers, no sandbox id anywhere (the SDK's fileUrl builds
 * `<origin>/files?...` and browsers add nothing) — but every sandbox's
 * access token is different, so the signature itself binds the sandbox:
 * compute the expected signature per ledger row not dead by its deadline
 * and take the match. An archived row counts: its file is one restore
 * away, and the door restores it.
 *
 * Two hashes per row asked — the row's token, then the signature — on the
 * event loop, on a face that asks for no credential, twice per request
 * behind a gateway (its lookupSandbox, then this node's door). So the rows
 * are asked in two rounds, those whose shell is up first: a URL is minted
 * against a sandbox in use and opened within minutes, and such rows are a
 * few hundred on a ledger of tens of thousands, most of them archived.
 * The others are asked only when none of those signed it — a sandbox that
 * then takes its seconds of cold start, or its restore, to answer anyway.
 * Measured 2026-11-18 on 25,000 rows, 300 of them up: a live sandbox's
 * signature is found in 2 ms, where one round over whole rows, with two
 * more hashes to compare by, took 140 ms; a well-formed signature nobody
 * signed costs both rounds, 65 ms; one of another length, nothing.
 *
 * This is the single-domain answer to what real E2B solves with one
 * subdomain per sandbox; the deliberate divergence is documented in the
 * protocol rules.
 */
function findRowBySignature(
  db: Db,
  signingSecret: string,
  material: SignatureMaterial,
  presented: Buffer,
): SandboxRow | undefined {
  const now = new Date();
  const signer = (candidates: SignerCandidate[]) =>
    candidates.find(
      (row) =>
        e2bView(row, now) !== 'dead' &&
        matchesToken(mintEnvdToken(signingSecret, row.id), material, presented),
    );
  const found =
    signer(listSignerCandidates(db, 'up')) ??
    signer(listSignerCandidates(db, 'down'));
  return found && findById(db, found.id);
}

/** The query half of a signed file URL, as the SDK's uploadUrl/downloadUrl mint it. */
export interface SignedFileQuery {
  path?: string;
  username?: string;
  signature?: string;
  signature_expiration?: string;
}

const SIGNED_FILE_QUERY_KEYS = [
  'path',
  'username',
  'signature',
  'signature_expiration',
] as const;

/**
 * The query half read off a bare query string — the gateway's
 * lookupSandbox hands the string over as it arrived on the wire, and it
 * is read here, beside the door that reads the real request, so the two
 * readings agree. URLSearchParams and Fastify's parser decode the four
 * keys alike (`+` a space, percent-escapes resolved).
 */
export function parseSignedFileQuery(raw: string): SignedFileQuery {
  const params = new URLSearchParams(raw);
  const query: SignedFileQuery = {};
  for (const key of SIGNED_FILE_QUERY_KEYS) {
    const value = params.get(key);
    if (value !== null) query[key] = value;
  }
  return query;
}

/** The signed material a query spells, in the SDK's order; the expiration rides along for the door's own check. */
function materialOf(
  query: SignedFileQuery,
  operation: SigningOperation,
): SignatureMaterial {
  const expirationUnix =
    query.signature_expiration === undefined
      ? undefined
      : Number(query.signature_expiration);
  return {
    path: query.path ?? '',
    operation,
    username: query.username ?? '',
    ...(expirationUnix === undefined ? {} : { expirationUnix }),
  };
}

/**
 * Which live sandbox does a bare signed query speak for — identity alone,
 * for the gateway's lookupSandbox. A root `/files` request carries no
 * sandbox id (the SDK builds the URL off the API origin), the signature
 * is the only key in it, and only this node's secret reads it: so the
 * gateway asks every node this and forwards to the one that says yes.
 * Nothing else is judged here — not the expiration, not the username: the
 * door the request is then forwarded to judges the whole query again, in
 * validateSigning order (authenticateSignedQuery). No signature, no
 * sandbox.
 */
export function sandboxOfSignedQuery(
  db: Db,
  signingSecret: string,
  query: SignedFileQuery,
  operation: SigningOperation,
): SandboxRow | undefined {
  const presented = query.signature && signatureBytes(query.signature);
  if (!presented) return undefined;
  return findRowBySignature(
    db,
    signingSecret,
    materialOf(query, operation),
    presented,
  );
}

/**
 * The one adjudication of a signed file query, in real envd's
 * validateSigning order: missing signature first, then the constant-time
 * match, and only then the expiration — a wrong signature must never learn
 * from the error whether it was also expired. Returns the sandbox id the
 * signature speaks for; throws the envd-dialect 401s.
 *
 * Two identity sources, mirroring the two URL forms:
 *  - pinned — the sandbox id arrived out of band (the `49983-<id>.<domain>`
 *    Host label, or the envd surface's E2b-Sandbox-Id header). The
 *    signature must match exactly that sandbox, real E2B's semantics: a
 *    signature minted for sandbox A opens no other sandbox's door, whatever
 *    else it would match. Existence/liveness is judged downstream by the
 *    wake gate (502, like every envd verb against a dead sandbox).
 *  - unpinned — the bare single-domain form: the signature itself is the
 *    identity, recovered by scanning the live ledger rows.
 */
export function authenticateSignedQuery(opts: {
  db: Db;
  signingSecret: string;
  query: SignedFileQuery;
  operation: SigningOperation;
  pinnedSandboxId?: string;
}): string {
  const { db, signingSecret, query, operation, pinnedSandboxId } = opts;
  if (!query.signature) {
    throw new E2bError(
      401,
      'unauthenticated',
      'missing signature query parameter',
    );
  }
  const material = materialOf(query, operation);
  const { expirationUnix } = material;
  const presented = signatureBytes(query.signature);
  const sandboxId =
    presented === null
      ? undefined
      : pinnedSandboxId !== undefined
        ? matchesToken(
            mintEnvdToken(signingSecret, pinnedSandboxId),
            material,
            presented,
          )
          ? pinnedSandboxId
          : undefined
        : findRowBySignature(db, signingSecret, material, presented)?.id;
  if (sandboxId === undefined) {
    throw new E2bError(401, 'unauthenticated', 'invalid signature');
  }
  if (
    expirationUnix !== undefined &&
    expirationUnix < Math.floor(Date.now() / 1000)
  ) {
    throw new E2bError(401, 'unauthenticated', 'signature is already expired');
  }
  return sandboxId;
}
