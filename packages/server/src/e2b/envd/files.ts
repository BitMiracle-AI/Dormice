import { pipeline } from 'node:stream';
import { createGunzip } from 'node:zlib';
import { resolveSandboxPath } from '@dormice/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { startExecHeartbeat } from '../../exec-heartbeat';
import {
  DiskFullError,
  FileNotFoundError,
  NotAFileError,
  type SandboxEntry,
} from '../../executor/executor';
import { EXPOSED_FILE_HEADERS, sendPreflight } from '../cors';
import { E2bError } from '../protocol';
import {
  CLIENT_STALL_SECONDS,
  type EnvdContext,
  sandboxIdOf,
  vetUsername,
  writeToClient,
} from './shared';

/**
 * The plain-HTTP file faces: GET /files streams out, POST /files streams in.
 * The handler cores take the sandbox id as a parameter because two doors
 * lead here — the envd surface (id in the E2b-Sandbox-Id header, token
 * auth) and the signed-URL surface at the daemon root (id recovered from
 * the signature itself, no headers at all).
 */
export function registerFileRoutes(
  app: FastifyInstance,
  ctx: EnvdContext,
): void {
  // The three routes a browser comes to with a signed URL, and they say
  // so: the surface's hooks ask the route (index.ts, config.signedUrl).
  const config = { signedUrl: true };

  // The browser preflight (see cors.ts); the auth hook waves OPTIONS
  // through — preflights are credential-less by spec.
  app.options('/files', { config }, async (request, reply) =>
    sendPreflight(request, reply),
  );

  app.get('/files', { config }, async (request, reply) =>
    serveFileDownload(ctx, sandboxIdOf(request), request, reply),
  );

  // No body limit of its own: an upload is a stream (a multipart form, an
  // octet-stream — index.ts has the parsers) and no limit is asked of a
  // stream; what one may hold is the disk's to say. A limit raised here
  // was read by one kind of parser only, the kind that takes a body into
  // memory whole (serveFileUpload has what that cost).
  app.post('/files', { config }, (request, reply) =>
    serveFileUpload(ctx, sandboxIdOf(request), request, reply),
  );
}

/**
 * Extension → MIME for the download face. Real envd serves the true type
 * (Go's mime.TypeByExtension) plus a content-disposition filename; a bare
 * octet-stream breaks consumers that read the type from headers — the
 * signed URL keeps the path in the query, so Microsoft's Office online
 * viewer sees neither a path extension nor a usable header and rejects
 * docx/xlsx/pptx at preflight (A/B-measured against real envd 2026-07-18:
 * these two headers alone flip the verdict). Unknown extensions honestly
 * fall back to octet-stream.
 */
const MIME_BY_EXTENSION: Record<string, string> = {
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  json: 'application/json',
  xml: 'text/xml; charset=utf-8',
  pdf: 'application/pdf',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  mp4: 'video/mp4',
  webm: 'video/webm',
  zip: 'application/zip',
  gz: 'application/gzip',
  tar: 'application/x-tar',
  wasm: 'application/wasm',
};

function contentTypeOf(name: string): string {
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : '';
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream';
}

/**
 * The types of the table above that a browser opens as a page and runs
 * the script of. A type added there that does the same belongs here.
 */
const RUNS_AS_A_PAGE = /^(text\/html|text\/xml|image\/svg\+xml)\b/;

/**
 * What such a page is answered with: everything a page does, less an
 * origin. Its scripts run, its forms submit, its links open (in windows
 * that are ordinary pages again), its downloads save; what it does not
 * have is same-origin — so no cookie, no storage, and no request that
 * anyone takes for this origin's own — nor a say over the page that
 * embeds it. With scripts alone a form's submit event never fired and a
 * link to a new tab did nothing: a self-contained report broke for no
 * gain. Each token was tried in a browser against a signed-in console
 * (2026-11-19): by fetch, through a popup, a frame, the console in a
 * popup and a blob page, the file was refused every time; with the
 * header taken away it minted a key every time.
 */
const PAGE_OF_NO_ORIGIN =
  'sandbox allow-scripts allow-forms allow-modals allow-popups allow-popups-to-escape-sandbox allow-downloads';

/**
 * RFC 5987 ext-value for the content-disposition filename.
 * encodeURIComponent leaves `'()*` bare, but they are not attr-chars.
 */
function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(
    /['()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/**
 * The client left mid-transfer — a canceled download, a closed tab, a
 * reader stalled past CLIENT_STALL_SECONDS (writeToClient made it gone).
 * Thrown into the executor's pump to stop the read; distinguished in the
 * catch because it is the client's own choice, not a daemon failure:
 * logging it as an error would bury the real mid-stream breaks (the
 * signal the 2026-08-08 truncation hunt ran on) under routine noise.
 */
class ClientGoneError extends Error {}

/**
 * The file's bytes went on past the length its download announced. Thrown
 * into the executor's pump to stop the read, like ClientGoneError; the
 * response is whole and ended by then, so nothing is wrong with it.
 */
class PastAnnouncedLength extends Error {}

type ParsedRange =
  | { kind: 'full' }
  | { kind: 'unsatisfiable' }
  | { kind: 'slice'; offset: number; end: number; length: number };

/**
 * One byte-range spec against a known size — what a video player actually
 * sends (an mp4's tail-of-file moov probe, a seek, Safari's opening
 * `bytes=0-1`). Multi-range, foreign units, and malformed specs are
 * lawfully ignored (RFC 9110 §14.2: Range is a request *modifier*) — the
 * full 200 is always a correct answer, so nothing here ever guesses.
 * A spec that names only bytes past EOF is the one hard refusal: 416,
 * because serving the full file for it would loop a naive resumer forever.
 */
function parseRangeHeader(
  header: string | string[] | undefined,
  size: number,
): ParsedRange {
  const raw = Array.isArray(header) ? header[0] : header;
  if (!raw) return { kind: 'full' };
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw.trim());
  if (!match || (match[1] === '' && match[2] === '')) return { kind: 'full' };
  if (match[1] === '') {
    // Suffix form: the last N bytes — the moov-atom fetch.
    const n = Number(match[2]);
    if (n === 0 || size === 0) return { kind: 'unsatisfiable' };
    const offset = Math.max(0, size - n);
    return { kind: 'slice', offset, end: size - 1, length: size - offset };
  }
  const offset = Number(match[1]);
  if (offset >= size) return { kind: 'unsatisfiable' };
  const end = match[2] === '' ? size - 1 : Math.min(Number(match[2]), size - 1);
  if (end < offset) return { kind: 'full' };
  return { kind: 'slice', offset, end, length: end - offset + 1 };
}

export async function serveFileDownload(
  ctx: EnvdContext,
  sandboxId: string,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<unknown> {
  const { db, executor } = ctx;
  const query = request.query as {
    path?: string;
    username?: string;
    download?: string;
  };
  if (!query.path) {
    throw new E2bError(400, 'invalid_argument', 'missing path query');
  }
  // download=1/true flips the disposition to attachment: a browser
  // NAVIGATING to the URL then saves instead of renders — the download
  // manager streams to disk with progress and (via Range) resume, which a
  // fetch-into-memory consumer can never offer for GB-sized files
  // (clawsgo's ask, 2026-07-31). Deliberately OUTSIDE the signature: the
  // signing material is pinned to real envd's getSignature, so admitting a
  // param would force SDK consumers to hand-roll signatures. Safe anyway —
  // the URL holder already has full read; attachment is strictly MORE
  // inert than inline (nothing renders on the sandbox origin), and
  // stripping the param merely restores today's default. Anything but the
  // two literal spellings keeps inline: the default must be untippable by
  // garbage, because media previews and Office viewers depend on it.
  const disposition =
    query.download === '1' || query.download === 'true'
      ? 'attachment'
      : 'inline';
  // Identity rides the username query on this face (the SDK's user option);
  // vetted before anything wakes.
  const user = vetUsername(query.username);
  const row = await ctx.wakeForUse(sandboxId);
  const stopHeartbeat = startExecHeartbeat(db, row);
  try {
    let entry: SandboxEntry;
    try {
      entry = await executor.statEntry(row.id, query.path, user);
      if (entry.type !== 'file') {
        throw new NotAFileError(`not a regular file: ${entry.path}`);
      }
    } catch (error) {
      if (error instanceof FileNotFoundError) {
        throw new E2bError(404, 'not_found', error.message);
      }
      if (error instanceof NotAFileError) {
        throw new E2bError(400, 'invalid_argument', error.message);
      }
      throw error;
    }
    const size = entry.sizeBytes;
    const modified = new Date(entry.modifiedTime).toUTCString();
    const ifRange = request.headers['if-range'];
    // We publish Last-Modified only. A stale date or any entity tag must
    // restart the download, even if the old offset is now past EOF.
    const range = parseRangeHeader(
      ifRange === undefined || ifRange === modified
        ? request.headers.range
        : undefined,
      size,
    );
    if (range.kind === 'unsatisfiable') {
      // Pre-hijack, so this rides the normal reply (the surface's CORS
      // hook already stamped it); content-range names the real size —
      // that is how a ranging client recovers.
      return reply
        .code(416)
        .header('accept-ranges', 'bytes')
        .header('content-range', `bytes */${size}`)
        .send({
          code: 'invalid_argument',
          message: `range not satisfiable for a ${size}-byte file`,
        });
    }
    const slice = range.kind === 'slice' ? range : undefined;
    // Size first, then stream: the SDK needs content-length (an empty
    // file is detected by `content-length: 0`), and nothing buffers here.
    const type = contentTypeOf(entry.name);
    reply.hijack();
    reply.raw.writeHead(slice ? 206 : 200, {
      'content-type': type,
      'content-disposition': `${disposition}; filename*=utf-8''${rfc5987(entry.name)}`,
      // A file a browser would open as a page is answered sandboxed: the
      // browser then gives the page an origin of its own, shared with
      // nothing. Without it the page is this origin's — at the root door
      // the gateway's, where the console lives — and a script in a
      // sandbox's file, opened by someone signed in to the console (a
      // link is enough), called the admin verbs as them: a file minted
      // itself an API key (measured in a browser, 2026-11-19). Other
      // types run nothing (and a PDF's viewer refuses a sandboxed
      // document), and an attachment is never shown.
      ...(disposition === 'inline' && RUNS_AS_A_PAGE.test(type)
        ? { 'content-security-policy': PAGE_OF_NO_ORIGIN }
        : {}),
      'content-length': String(slice ? slice.length : size),
      'last-modified': modified,
      // Real envd's promise, now kept: ranges are honored (video playback
      // and download resume are impossible without them), so advertising
      // them is the truth.
      'accept-ranges': 'bytes',
      ...(slice
        ? { 'content-range': `bytes ${slice.offset}-${slice.end}/${size}` }
        : {}),
      // The hijacked head bypasses reply.header(), so the CORS promise
      // (cors.ts: every file-face response is browser-readable) is
      // re-stated here.
      'access-control-allow-origin': '*',
      'access-control-expose-headers': EXPOSED_FILE_HEADERS,
    });
    // The body is the length the head announced, byte for byte, and the
    // response ends with it — whatever the sandbox sends, and whenever.
    // The length is one program's answer in there (stat) and the bytes
    // are another's, a moment later (cat, dd): a file that grew in
    // between — a log being written — sends more, and so does a sandbox
    // that means to, since both programs are its own to replace. Bytes
    // past the announced length are, to whoever reads this response, the
    // start of the next one on the connection; and the reader is the
    // gateway, which keeps its connections to a node and hands the next
    // caller's request the one this response left. A sandbox that sent
    // its extra bytes late had them delivered as the answer to another
    // sandbox's command (measured through the gateway, 2026-11-19). So:
    // the response is ended the moment its last announced byte is out,
    // not when the read is — a read that lingers holds nobody's
    // connection — and the read is cut at its first byte past that. A
    // body that ends short is a broken transfer, said at once by closing
    // the connection (the catch below), not left for the reader to wait
    // out.
    //
    // 'finish' (end's callback) means handed to the KERNEL, not received:
    // the kernel socket buffer absorbs megabytes past our 'drain'-paced
    // writes (loopback especially), and a slow client is still catching up
    // when we get here. Whoever destroys the socket now orphans that tail
    // — and Linux deliberately kills orphaned sockets facing a zero-window
    // reader in ~30s, RST-ing the last bytes away (measured 2026-08-08 on
    // the test host: 8 MB at 200 KB/s arrived 32-96 KB short; announcing
    // `connection: close` only moved the destroy earlier via destroySoon).
    // So: no close announcement, and nothing here destroys the socket.
    // Keep-alive keeps the fd open, and the connection ends with its
    // client's close or with the idle timer the server arms at 'finish'
    // (keepAliveTimeout, seconds). A longer grace was once set here, on
    // the response's socket after 'finish' — which the server has taken
    // off the response by then, so it never ran, and is gone.
    // Listen, then end — not end(callback): inject()'s mock end() treats a
    // function first-arg as body data.
    //
    // A client that left may have no 'finish' to give, and has emitted
    // its 'close' already. A response that still has its head to write
    // when its socket is gone never emits 'finish' — the download of an
    // empty file, whose head goes out with end() — and from Node 24.22
    // on neither does one whose last chunk is out when its client resets
    // the connection (measured 2026-11-18 on Node 22.12, 22.23, 24.18,
    // 24.22 and 26.13). Waiting on 'finish' alone, this handler then
    // never returned and the heartbeat below never stopped: such a
    // download kept its sandbox from freezing until the daemon restarted.
    const finish = async () => {
      if (reply.raw.destroyed || reply.raw.writableFinished) return;
      const flushed = new Promise<void>((resolve) => {
        reply.raw.once('finish', resolve);
        reply.raw.once('close', resolve);
      });
      if (!reply.raw.writableEnded) reply.raw.end();
      await flushed;
    };
    let owed = slice ? slice.length : size;
    if (owed > 0) {
      try {
        await executor.readFileStream(
          row.id,
          query.path,
          async (chunk) => {
            if (owed > 0) {
              const part = chunk.subarray(0, owed);
              // Backpressure: the wait pauses the pipe all the way into
              // the container until the client takes the chunk. A client
              // that never will — gone, or stalled until writeToClient
              // let it go — aborts the stream: the throw travels up
              // through the executor's pump, which destroys the exec
              // stream, and lands in the catch below.
              const outcome = await writeToClient(reply.raw, part);
              if (outcome !== 'taken') {
                throw new ClientGoneError(
                  outcome === 'stalled'
                    ? `client took no byte for ${CLIENT_STALL_SECONDS}s mid-download`
                    : 'client disconnected mid-download',
                );
              }
              owed -= part.length;
              // Ended here, waited for below: the read goes on at its
              // own pace, not at the pace its client takes the tail.
              if (owed === 0) reply.raw.end();
              if (part.length === chunk.length) return;
            }
            throw new PastAnnouncedLength();
          },
          user,
          slice ? { offset: slice.offset, length: slice.length } : undefined,
        );
      } catch (error) {
        // With the body out, how the read ended is not this response's:
        // the cut above is this handler's own, anything else is said in
        // the log and no more.
        if (owed > 0) throw error;
        if (!(error instanceof PastAnnouncedLength)) {
          request.log.warn(
            error,
            'a file read failed after its whole body was sent',
          );
        }
      }
    }
    if (owed > 0) {
      throw new Error(
        `${entry.path} ended ${owed} bytes short of the ${slice ? slice.length : size} announced`,
      );
    }
    await finish();
  } catch (error) {
    if (reply.raw.headersSent) {
      // Mid-stream failure: the body length will not match the announced
      // content-length — the client sees a broken transfer, honestly.
      // A client that left on its own is routine, not an error.
      if (error instanceof ClientGoneError) {
        request.log.info(error.message);
      } else {
        request.log.error(error, 'file download broke mid-stream');
      }
      reply.raw.destroy();
      return;
    }
    throw error;
  } finally {
    stopHeartbeat();
  }
}

export async function serveFileUpload(
  ctx: EnvdContext,
  sandboxId: string,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<unknown> {
  const { db, executor } = ctx;
  const query = request.query as { path?: string; username?: string };
  // An upload comes in two shapes, real envd's two (its upload.go): a
  // multipart form, or a raw body that says it is an octet-stream. Both
  // arrive here as streams. A body of a type one of the buffering
  // parsers takes — text/plain, JSON, Connect's — was read into memory
  // whole, and with the limit this route used to lift for its streams
  // that parser had none: one such POST longer than the longest string
  // the runtime makes ended the process (measured on a test machine,
  // 2026-11-19: text/plain sent to the signed door through the gateway,
  // by a caller holding nothing but a sandbox's id — the signature is
  // judged only once the body is in — and the node gone 528 MiB in),
  // and a shorter one went to the executor as the stream it was not.
  // Refused, in real envd's words, before the sandbox is woken. (A body
  // of any other type never gets this far: Fastify's 415.)
  const body = request.body as NodeJS.ReadableStream | undefined;
  if (!request.isMultipart() && typeof body?.pipe !== 'function') {
    throw new E2bError(
      400,
      'invalid_argument',
      `unsupported content type: ${request.headers['content-type'] ?? '(none)'}, expected multipart/form-data or application/octet-stream`,
    );
  }
  const user = vetUsername(query.username);
  const row = await ctx.wakeForUse(sandboxId);
  const stopHeartbeat = startExecHeartbeat(db, row);
  try {
    const written: Array<{ name: string; type: 'file'; path: string }> = [];
    const writeOne = async (path: string, content: NodeJS.ReadableStream) => {
      try {
        await executor.writeFileStream(row.id, path, content, user);
      } catch (error) {
        if (error instanceof NotAFileError) {
          throw new E2bError(400, 'invalid_argument', error.message);
        }
        // zlib's own refusals (Z_DATA_ERROR, Z_BUF_ERROR): the body was
        // not the gzip its Content-Encoding said — the caller's mistake.
        if (String((error as NodeJS.ErrnoException).code).startsWith('Z_')) {
          throw new E2bError(
            400,
            'invalid_argument',
            `the body is not valid gzip, though Content-Encoding says gzip: ${(error as Error).message}`,
          );
        }
        if (error instanceof DiskFullError) {
          throw new E2bError(507, 'not_enough_space', error.message);
        }
        throw error;
      }
      const resolved = resolveSandboxPath(path, user);
      written.push({
        name: resolved.slice(resolved.lastIndexOf('/') + 1),
        type: 'file',
        path: resolved,
      });
    };

    if (request.isMultipart()) {
      // The SDK's default upload shape: one part per file, field name
      // `file`, the part's filename carrying the destination path — and
      // real envd's rule for the rest (its upload.go), both halves. The
      // URL's path is where an upload lands when it names one, a part's
      // filename only when it names none; and a part named `file` is the
      // upload with a filename or without (the parser hands it over as a
      // file either way: shared.ts UPLOAD_PARSER_OPTIONS). files.write
      // cannot tell the order — it sends the two equal, or no path at
      // all — but a signed URL can: uploadUrl(path) is minted for a
      // browser's form, whose filename is the user's own. With the
      // filename first, such a file landed at its own local name under
      // the user's home and not at the path that was signed for it, a
      // signature for one path wrote to any, and a part with no filename
      // at all — E2B's own presigned example — wrote nothing and was
      // answered 200 (found by review, 2026-11-17).
      const landed = new Set<string>();
      for await (const part of request.parts()) {
        if (part.type !== 'file') continue;
        const destination = query.path || part.filename;
        if (!destination) {
          throw new E2bError(
            400,
            'invalid_argument',
            'multipart upload names no destination: no ?path= on the URL and no filename on the part',
          );
        }
        // Real envd's refusal, in its words: a second file under a name
        // already written by this request would replace the first unsaid.
        const resolved = resolveSandboxPath(destination);
        if (landed.has(resolved)) {
          throw new E2bError(
            400,
            'invalid_argument',
            `you cannot upload multiple files to the same path '${resolved}' in one upload request, only the first specified file was uploaded`,
          );
        }
        landed.add(resolved);
        await writeOne(destination, part.file);
      }
    } else {
      // Octet-stream (the SDK's streaming/gzip shape): path in the query.
      if (!query.path) {
        throw new E2bError(400, 'invalid_argument', 'missing path query');
      }
      // The SDK's gzip option is a Content-Encoding on the whole body (it
      // implies octet-stream). The sandbox must receive the decoded bytes —
      // storing the gzip framing is delivering a corrupted file (measured
      // 2026-07-10 under the Python SDK, whose write(gzip=True) uses this).
      let content = body as NodeJS.ReadableStream;
      if (request.headers['content-encoding'] === 'gzip') {
        // pipeline, not pipe: the decoder's errors have their home in the
        // tick it is made. A body that is not gzip is refused at its
        // first bytes, while the executor is still three dockerd round
        // trips from listening to this stream — and an 'error' nobody
        // listens for is the daemon's end: one such upload, from anyone
        // holding a sandbox's token or a signed URL, took the process
        // down and every sandbox's streams with it (found by review,
        // 2026-11-17). The executor learns the stream's fate when it gets
        // there (docker.ts startInContainer).
        const gunzip = createGunzip();
        pipeline(content, gunzip, () => {});
        content = gunzip;
      }
      await writeOne(query.path, content);
    }
    return await reply.code(200).send(written);
  } finally {
    stopHeartbeat();
  }
}
