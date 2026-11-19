import http from 'node:http';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { relayUpgrade } from './upgrade-relay';

/**
 * The relay between a door and a far end that is a bare socket: what the
 * far end answers a handshake with is the test's to say, byte for byte.
 */
describe('relayUpgrade', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  const listening = (server: net.Server) =>
    new Promise<number>((resolve) => {
      server.listen(0, '127.0.0.1', () => {
        cleanups.push(() => server.close());
        resolve((server.address() as net.AddressInfo).port);
      });
    });

  /** A far end that does `answer` with the first bytes it is sent, and a door that relays every upgrade to it. */
  async function stack(answer: (socket: net.Socket) => void) {
    const far = { first: '', later: '', open: 0 };
    const farPort = await listening(
      net.createServer((socket) => {
        far.open += 1;
        socket.on('error', () => {});
        socket.on('close', () => {
          far.open -= 1;
        });
        socket.once('data', (chunk) => {
          far.first = chunk.toString('latin1');
          socket.on('data', (more) => {
            far.later += more.toString('latin1');
          });
          answer(socket);
        });
      }),
    );
    const door = http.createServer((_req, res) => res.end('the door'));
    door.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      relayUpgrade(req, socket, head, net.connect(farPort, '127.0.0.1'));
    });
    const doorPort = await listening(door);
    cleanups.push(() => door.closeAllConnections());
    return { far, doorPort };
  }

  const HANDSHAKE =
    'GET /ws HTTP/1.1\r\nHost: door\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n';

  /** A client's whole exchange: what it read, and whether the door closed the connection. */
  function exchange(
    port: number,
    opts: { first?: string; next?: string } = {},
  ): Promise<{ bytes: Buffer; closed: boolean }> {
    return new Promise((resolve) => {
      const chunks: Buffer[] = [];
      const socket = net.connect(port, '127.0.0.1', () => {
        socket.write(opts.first ?? HANDSHAKE);
        if (opts.next !== undefined) {
          setTimeout(() => socket.write(opts.next as string), 100);
        }
      });
      const done = (closed: boolean) => {
        socket.destroy();
        resolve({ bytes: Buffer.concat(chunks), closed });
      };
      socket.on('data', (chunk: Buffer) => chunks.push(chunk));
      socket.on('end', () => done(true));
      socket.on('error', () => done(true));
      setTimeout(() => done(false), 3_000);
    });
  }

  it('a 101 joins the two: bytes that came with it reach the client, bytes the client sent with its handshake and after reach the far end', async () => {
    const t = await stack((socket) => {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nfirst frame',
      );
      socket.on('data', () => {
        if (t.far.later.endsWith('sent later')) socket.end();
      });
    });
    const got = await exchange(t.doorPort, {
      first: `${HANDSHAKE}sent early`,
      next: ', sent later',
    });
    expect(got.bytes.toString()).toBe(
      'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\nfirst frame',
    );
    expect(t.far.first).toBe(HANDSHAKE);
    expect(t.far.later).toBe('sent early, sent later');
  });

  it('any other answer is relayed in the framing it came in, on a connection that closes after it: a chunked one stays chunked, what the client sends next reaches nobody, and the far connection is closed too', async () => {
    const t = await stack((socket) => {
      socket.write(
        'HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\nKeep-Alive: timeout=5\r\nX-App: yes\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n',
      );
    });
    const got = await exchange(t.doorPort, {
      next: 'GET /next HTTP/1.1\r\nHost: someone.else\r\n\r\n',
    });
    expect(got.bytes.toString()).toBe(
      'HTTP/1.1 404 Not Found\r\nTransfer-Encoding: chunked\r\nX-App: yes\r\nConnection: close\r\n\r\n5\r\nhello\r\n6\r\n world\r\n0\r\n\r\n',
    );
    expect(got.closed).toBe(true);
    expect(t.far.later).toBe('');
    await expect.poll(() => t.far.open).toBe(0);
  });

  it('an answer is written out whole before the client’s connection is closed — however far behind the far connection’s close its writing is — and closed then, whether the client closes its side or not', async () => {
    const body = Buffer.alloc(512 * 1024, 0x61);
    for (const closes of [false, true]) {
      const farPort = await listening(
        net.createServer((socket) => {
          socket.on('error', () => {});
          socket.once('data', () => {
            socket.write(
              `HTTP/1.1 200 OK\r\nContent-Length: ${body.length}\r\n\r\n`,
            );
            if (closes) socket.end(body);
            else socket.write(body);
          });
        }),
      );
      // A client that takes what it is sent a little at a time, and never
      // ends its own side.
      const taken: Buffer[] = [];
      const client = new Duplex({
        read() {},
        write(chunk: Buffer, _encoding, done) {
          taken.push(chunk);
          setTimeout(done, 2);
        },
      });
      const closed = new Promise((resolve) => client.once('close', resolve));
      relayUpgrade(
        {
          method: 'GET',
          url: '/ws',
          rawHeaders: ['Host', 'door', 'Upgrade', 'websocket'],
        } as http.IncomingMessage,
        client,
        Buffer.alloc(0),
        net.connect(farPort, '127.0.0.1'),
      );
      await closed;
      const answer = Buffer.concat(taken);
      expect(answer.length - (answer.indexOf('\r\n\r\n') + 4)).toBe(
        body.length,
      );
    }
  });

  it('an answer the far end did not finish does not read as one that ended: the chunked body is left without its last chunk', async () => {
    const t = await stack((socket) => {
      socket.write(
        'HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n5\r\nhello\r\n',
      );
      setTimeout(() => socket.destroy(), 50);
    });
    const got = await exchange(t.doorPort);
    expect(got.bytes.toString()).toMatch(/\r\n\r\n5\r\nhello\r\n$/);
    expect(got.closed).toBe(true);
  });

  it('a client that ends its side before the far end has answered takes the far connection with it', async () => {
    // A far end that reads and says nothing, as an app that hangs does.
    const t = await stack(() => {});
    const socket = net.connect(t.doorPort, '127.0.0.1', () =>
      socket.write(HANDSHAKE),
    );
    socket.on('error', () => {});
    await expect.poll(() => t.far.first).toBe(HANDSHAKE);
    expect(t.far.open).toBe(1);
    // An end, not a reset: the client's half of the connection only.
    socket.end();
    await expect.poll(() => t.far.open).toBe(0);
    socket.destroy();
  });

  it('a far end the dial does not reach is the caller’s to answer for, once', async () => {
    const closed = net.createServer();
    const port = await listening(closed);
    await new Promise((resolve) => closed.close(resolve));
    let told = 0;
    const door = http.createServer();
    door.on('upgrade', (req, socket, head) => {
      socket.on('error', () => socket.destroy());
      relayUpgrade(req, socket, head, net.connect(port, '127.0.0.1'), () => {
        told += 1;
        socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      });
    });
    const got = await exchange(await listening(door));
    expect(got.bytes.toString()).toBe('HTTP/1.1 502 Bad Gateway\r\n\r\n');
    expect(got.closed).toBe(true);
    expect(told).toBe(1);
  });
});
