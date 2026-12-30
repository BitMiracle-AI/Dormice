import http from 'node:http';
import type net from 'node:net';
import { type Duplex, type Readable, Transform } from 'node:stream';

/** What an answer said of the connection it came on, which is not the one it leaves on. */
export const OF_ITS_CONNECTION = new Set(['connection', 'keep-alive']);

/** An answer's head as it came — casing, order, repeats — or, `last`, as the last thing its connection carries. */
function headOf(res: http.IncomingMessage, last: boolean): string {
  let text = `HTTP/1.1 ${res.statusCode} ${res.statusMessage}\r\n`;
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    const name = res.rawHeaders[i] as string;
    if (last && OF_ITS_CONNECTION.has(name.toLowerCase())) continue;
    text += `${name}: ${res.rawHeaders[i + 1]}\r\n`;
  }
  return `${text}${last ? 'Connection: close\r\n' : ''}\r\n`;
}

/**
 * The chunked framing the parser took off a body, put back: the head
 * still says chunked, and a body that stops short must not read as one
 * that ended.
 */
function chunked(): Transform {
  return new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (chunk.length === 0) return done();
      done(
        null,
        Buffer.concat([
          Buffer.from(`${chunk.length.toString(16)}\r\n`),
          chunk,
          Buffer.from('\r\n'),
        ]),
      );
    },
    flush(done) {
      done(null, '0\r\n\r\n');
    },
  });
}

/**
 * A door's own answer to an offer of an upgrade it does not take — a
 * refusal, written by hand: an upgrade has no response object — and the
 * connection closed once it is out. Every such answer of either door is
 * this one.
 *
 * Closed here, because nothing else will. The socket has left the HTTP
 * server and its timers, and the door leaves its sockets half open: an
 * end written to one closes it only when the client's own end is heard —
 * which is never, while a byte the client sent after its head lies
 * unread (an end is the last thing read). Ended and left at that, a
 * refused handshake with anything sent after it held its connection for
 * good: 20,099 of 20,099 such connections were open twenty seconds on
 * at a gateway that had refused them all, a descriptor and up to 82 KiB
 * each, from a caller holding no credential — and at its descriptor
 * limit the door answered nobody (measured 2026-11-19).
 */
export function refuseUpgrade(
  socket: Duplex,
  status: number,
  message: string,
  retryAfterSeconds?: number,
): void {
  if (socket.destroyed || socket.writableEnded) return;
  const body = JSON.stringify({ message });
  const retry =
    retryAfterSeconds === undefined
      ? ''
      : `retry-after: ${retryAfterSeconds}\r\n`;
  socket.once('finish', () => socket.destroy());
  // Nothing the client sends from here on is anybody's.
  socket.resume();
  socket.end(
    `HTTP/1.1 ${status} ${http.STATUS_CODES[status] ?? ''}\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n${retry}connection: close\r\n\r\n${body}`,
  );
}

/**
 * A WebSocket handshake carried to where it is going — `upstream`, the
 * dial to the far end, still under way — and the two connections joined
 * only once the far end has switched protocols. Both doors' upgrade
 * halves end here: the node's toward the sandbox (sandbox-proxy.ts), the
 * gateway's toward the node (gateway/forward.ts). From this call on the
 * two connections are this function's to end; `unreached` is what the
 * caller tells a client whose far end the dial never reached.
 *
 * The far end is a tenant's program and answers what it likes. A 101 is
 * the tunnel: from there the bytes are the two ends' own. Anything else
 * is an HTTP answer, relayed as one — status, headers, body, in the
 * framing it came in — on a connection that says it is closing and,
 * once the answer is out, does.
 *
 * The two used to be piped together before the far end had said anything.
 * An app that answered a handshake as the plain request it also is, and
 * kept its connection open as any HTTP/1.1 server does, left the client
 * holding what it took for a kept-alive connection to this door and what
 * was in fact a pipe into that one sandbox. A reverse proxy in front
 * pools such a connection and sends the next request down it, whoever
 * that request is from and whatever host it names: measured on a test
 * machine behind Caddy 2.10, 2026-11-19 — after one WebSocket handshake
 * for one sandbox, the next ten for another sandbox and ten for the door
 * itself were delivered to the first sandbox's app and answered by it.
 * No intent is needed: any server that does not speak the protocol
 * offered answers that way.
 *
 * The handshake is replayed by an HTTP client rather than as bytes, so
 * what comes back is read by a parser: interim responses, framing and
 * the end of the answer are its to find. The request's head travels as
 * it came (rawHeaders: casing, order, repeats, the Host).
 */
export function relayUpgrade(
  req: http.IncomingMessage,
  socket: Duplex,
  head: Buffer,
  upstream: net.Socket,
  unreached: () => void = () => {},
): void {
  // The client's going takes the far connection with it, whenever.
  socket.once('close', () => upstream.destroy());
  // The far end's going before it has answered takes the client's —
  // unless the client is being told why on its way out (`unreached`),
  // which closes it once that is said.
  const unanswered = () => {
    if (!socket.writableEnded) socket.destroy();
  };
  upstream.once('close', unanswered);
  let reached = false;
  // An error is followed by the close above; only a dial's failure has
  // something to say first.
  upstream.on('error', () => {
    if (!reached) unreached();
  });

  // A client's end is its going, whenever it comes, and takes the far
  // connection with it. It may be an end with no close — the door leaves
  // its sockets half open — and an end nobody acts on leaves both
  // connections, and the heartbeat that keeps the sandbox awake, for as
  // long as the far end says nothing: a tab closed on an app that had
  // not answered, or on one that answered and does not close in turn
  // (both of the door's connections still open, the sandbox's idle
  // clock still being refreshed; measured 2026-11-19). A client that
  // ends its side and reads on gets nothing more — as from Node's own
  // server, which ends a request whose client has ended its side
  // (measured, Node 26).
  //
  // Before the far end has answered nothing is being read from the
  // client: a read of nothing is what lets its end be heard without
  // taking a byte that is the tunnel's.
  const peek = () => {
    socket.read(0);
  };
  const left = () => upstream.destroy();
  socket.on('readable', peek);
  socket.once('end', left);

  // Once the far end has answered — a tunnel or a plain answer, `source`
  // is what the client is being sent — the client's connection ends when
  // the last of that has left this process, and not with the far
  // connection: closed there, what was still waiting here to be written
  // to a reader behind was dropped. Of an answer (a request with no
  // agent closes its connection at the answer's end), and of a tunnel's
  // last burst alike — an app that writes and exits: through both doors,
  // 5 of 51 such endings between 400 KB and 2.4 MB came 10 to 60 KB
  // short, each a clean end (measured 2026-11-19). A source that broke
  // off is over for the client at once, short of what its framing
  // promised. What this does not cover is the kernel's: a client still
  // sending to a connection closed under it can be reset out of bytes
  // it had yet to read — as it can straight at an app that exits.
  const answered = (source: Readable, whole: () => boolean) => {
    socket.off('readable', peek);
    upstream.off('close', unanswered);
    socket.once('finish', () => socket.destroy());
    source.once('close', () => {
      if (!whole()) socket.destroy();
    });
  };

  upstream.once('connect', () => {
    reached = true;
    let handshake: http.ClientRequest;
    try {
      handshake = http.request({
        // No agent: the connection is this one, and it is not kept.
        createConnection: () => upstream,
        method: req.method,
        path: req.url,
        headers: req.rawHeaders,
      });
    } catch {
      // The client has its own checks of a target and of header values,
      // and they are not the server parser's: what one let through the
      // other may refuse to write. No byte the parser accepts was found
      // to do it (Node 22.12 to 26.13), and a throw in a listener is
      // the process's end, so the case is answered all the same.
      refuseUpgrade(socket, 400, 'the handshake could not be relayed');
      upstream.destroy();
      return;
    }
    handshake.on('upgrade', (res, _upstream, early) => {
      answered(upstream, () => upstream.readableEnded);
      socket.write(headOf(res, false), 'latin1');
      if (early.length > 0) socket.write(early);
      if (head.length > 0) upstream.write(head);
      // In a tunnel the client's end is passed on behind the last of
      // what it sent, and the far connection goes once that is out.
      socket.off('end', left);
      upstream.once('finish', () => upstream.destroy());
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    handshake.on('response', (res) => {
      answered(res, () => res.complete);
      socket.write(headOf(res, true), 'latin1');
      const reframed = /(^|,)\s*chunked\s*$/i.test(
        res.headers['transfer-encoding'] ?? '',
      );
      (reframed ? res.pipe(chunked()) : res).pipe(socket);
      // Nothing the client sends from here on is anybody's.
      socket.resume();
    });
    // The far end went, or said something that is not HTTP, before it
    // had answered.
    handshake.on('error', () => socket.destroy());
    handshake.end();
  });
}
