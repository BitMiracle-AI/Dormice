import http from 'node:http';
import type net from 'node:net';
import { type Duplex, Transform } from 'node:stream';

/** What an answer said of the connection it came on, which is not the one it leaves on. */
const OF_ITS_CONNECTION = new Set(['connection', 'keep-alive']);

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
  // The two connections end together: the client's going takes the far
  // connection with it, and the far end's takes the client's — unless an
  // answer of the far end's is still on its way out (below).
  let endClient = (): void => {
    socket.destroy();
  };
  socket.once('close', () => upstream.destroy());
  upstream.once('close', () => endClient());
  let reached = false;
  // An error is followed by the close above; only a dial's failure has
  // something to say first.
  upstream.on('error', () => {
    if (!reached) unreached();
  });

  // A client that goes before the far end has answered takes its
  // handshake with it. Its going may be an end with no close — the door
  // leaves its sockets half open — and nothing is being read from it
  // yet: a read of nothing is what lets the end be heard without taking
  // a byte that is the tunnel's. Unheard, a tab closed on an app that
  // had not answered left the connection to the app, and the heartbeat
  // that keeps its sandbox awake, for as long as the app said nothing.
  const peek = () => {
    socket.read(0);
  };
  const left = () => upstream.destroy();
  socket.on('readable', peek);
  socket.once('end', left);
  const answered = () => {
    socket.off('readable', peek);
    socket.off('end', left);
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
      socket.end(
        'HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n',
      );
      upstream.destroy();
      return;
    }
    handshake.on('upgrade', (res, _upstream, early) => {
      answered();
      socket.write(headOf(res, false), 'latin1');
      if (early.length > 0) socket.write(early);
      if (head.length > 0) upstream.write(head);
      socket.pipe(upstream);
      upstream.pipe(socket);
    });
    handshake.on('response', (res) => {
      answered();
      // The far connection may go now, and does — a request with no
      // agent closes its connection at the answer's end. The client's
      // goes when the answer is out: ended with the far connection's
      // close, a large answer to a reader still behind lost its tail.
      endClient = () => {};
      socket.write(headOf(res, true), 'latin1');
      const reframed = /(^|,)\s*chunked\s*$/i.test(
        res.headers['transfer-encoding'] ?? '',
      );
      (reframed ? res.pipe(chunked()) : res).pipe(socket);
      socket.once('finish', () => socket.destroy());
      // Nothing the client sends from here on is anybody's.
      socket.resume();
      // An answer the far end did not finish is over for the client
      // too, short of what its framing promised.
      res.once('close', () => {
        if (!res.complete) socket.destroy();
      });
    });
    // The far end went, or said something that is not HTTP, before it
    // had answered.
    handshake.on('error', () => socket.destroy());
    handshake.end();
  });
}
