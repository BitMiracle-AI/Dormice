import fastifyStatic from '@fastify/static';
import type { FastifyReply } from 'fastify';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import {
  hashPassword,
  mintSession,
  mintSessionSecret,
  SESSION_COOKIE,
  SESSION_TTL_SECONDS,
  tokensEqual,
  verifyPassword,
} from '../auth';
import type { Config } from '../config';
import { getConsoleAccount, setConsoleAccount } from '../db/account';
import type { Db } from '../db/db';
import { LoginThrottle } from '../login-throttle';

export interface ConsoleRoutesOptions {
  config: Config;
  db: Db;
  /**
   * Where the built web console lives (packages/console/dist). Injected so
   * tests point it at a fixture and embedders can omit it; absent means
   * /console answers an honest 404 instead of guessing at paths.
   */
  consoleDistDir?: string;
}

// No Secure flag: the gateway speaks plain http on 127.0.0.1 by design, and
// behind a TLS reverse proxy the browser-facing side is the proxy's job.
const COOKIE_OPTIONS = {
  httpOnly: true,
  sameSite: 'strict',
  path: '/',
} as const;

const messageResponse = z.object({ message: z.string() });

/**
 * The web console's own surface: account + session endpoints and the static
 * SPA — on the gateway, the fleet's one door, since design record #24:
 * one console, one account, whatever the number of nodes. Everything else
 * the console does goes through the gateway's verbs with the session
 * cookie — the same verbs, the same truth as the SDK and CLI.
 *
 * The credential model: the fleet token is the root of trust (machine
 * credential, lives in the gateway's env), the account is the human
 * convenience derived from it. Setup requires the token and overwrites the
 * account — first-run initialization, password change and forgot-password
 * are all that one verb, so there is no registration race (an open "first
 * visitor becomes admin" door on a public URL) and no recovery flow.
 */
export const consoleRoutes: FastifyPluginAsyncZod<
  ConsoleRoutesOptions
> = async (app, { config, db, consoleDistDir }) => {
  // Per-app, not module-global: each gateway (and each test app) gets its
  // own counters. The login's alone: setup says why it is not behind them.
  const throttle = new LoginThrottle();

  const setSessionCookie = (reply: FastifyReply, sessionSecret: string) => {
    reply.setCookie(SESSION_COOKIE, mintSession(sessionSecret), {
      ...COOKIE_OPTIONS,
      // The cookie lives exactly as long as the HMAC inside it is valid.
      maxAge: SESSION_TTL_SECONDS,
    });
  };

  // Open by design: it answers only "is setup still pending", which the
  // login page needs before any credential exists. An attacker learns
  // nothing usable — completing setup requires the API token either way.
  app.post(
    '/console/auth/status',
    {
      schema: {
        response: { 200: z.object({ accountExists: z.boolean() }) },
      },
    },
    async () => ({ accountExists: getConsoleAccount(db) !== undefined }),
  );

  app.post(
    '/console/auth/setup',
    {
      schema: {
        body: z.object({
          token: z.string().min(1),
          username: z.string().trim().min(1).max(64),
          // Length is the only strength rule: composition rules push people
          // toward Password1! and help nobody.
          password: z.string().min(8).max(128),
        }),
        response: {
          200: z.object({ loggedIn: z.literal(true) }),
          401: messageResponse,
        },
      },
    },
    async (request, reply) => {
      // Deliberately the fleet token only, never a minted API key: this verb
      // resets the human account, and a leaked machine credential must not
      // escalate into a console takeover. The token's root of trust is
      // filesystem access to the gateway's env file — exactly what a
      // recovery path should require.
      //
      // Not behind the login backoff, on purpose. The backoff is for a
      // password, which a person chose; the token is as long as the one
      // every Bearer verb compares without counting. And behind the one
      // reverse proxy the backoff's key is the same address for everybody
      // (login-throttle.ts), so whoever guesses passwords shuts the door
      // on the operator's right one too: sixteen wrong guesses in nine
      // minutes, then one every five, and the right password was refused
      // 108 times of 108 in the hour that followed — and so was this
      // verb, the way back in for an operator locked out (measured
      // 2026-11-20). It stays open: the holder of the token gets in.
      if (!tokensEqual(request.body.token, config.DORMICE_API_TOKEN)) {
        return reply.code(401).send({ message: 'invalid API token' });
      }
      const account = setConsoleAccount(db, {
        username: request.body.username,
        passwordHash: await hashPassword(request.body.password),
        // A fresh secret voids every existing session — the semantics a
        // password (re)set should have.
        sessionSecret: mintSessionSecret(),
      });
      setSessionCookie(reply, account.sessionSecret);
      return { loggedIn: true as const };
    },
  );

  app.post(
    '/console/auth/login',
    {
      schema: {
        // min(1) only: the password policy is enforced where passwords are
        // set; login must accept whatever was stored.
        body: z.object({
          username: z.string().min(1),
          password: z.string().min(1),
        }),
        response: {
          200: z.object({ loggedIn: z.literal(true) }),
          401: messageResponse,
          409: messageResponse,
          429: messageResponse,
        },
      },
    },
    async (request, reply) => {
      const wait = throttle.retryAfterSeconds(request.ip);
      if (wait > 0) {
        return reply.code(429).send({
          message: `too many failed attempts — retry in ${wait}s`,
        });
      }
      const account = getConsoleAccount(db);
      if (!account) {
        // Not a failed guess (nothing exists to guess at), so no throttle
        // hit — an honest pointer to setup instead.
        return reply.code(409).send({
          message: 'no account exists yet — complete setup with the API token',
        });
      }
      // Counted before it is judged, and uncounted by the success below:
      // the judging waits on scrypt, and a guess counted only after its
      // wait let every guess that arrived meanwhile past the check above —
      // a burst of two hundred was two hundred passwords tried, where the
      // backoff allows six (found by review, 2026-11-17). The check and
      // the count are one synchronous step now; nothing arrives between.
      throttle.recordFailure(request.ip);
      // Evaluate both factors unconditionally so a wrong username costs the
      // same time as a wrong password.
      const usernameOk = tokensEqual(request.body.username, account.username);
      const passwordOk = await verifyPassword(
        request.body.password,
        account.passwordHash,
      );
      if (!usernameOk || !passwordOk) {
        return reply
          .code(401)
          .send({ message: 'invalid username or password' });
      }
      throttle.clear(request.ip);
      setSessionCookie(reply, account.sessionSecret);
      return { loggedIn: true as const };
    },
  );

  app.post(
    '/console/auth/logout',
    {
      schema: {
        response: { 200: z.object({ loggedIn: z.literal(false) }) },
      },
    },
    async (_request, reply) => {
      reply.clearCookie(SESSION_COOKIE, COOKIE_OPTIONS);
      return { loggedIn: false as const };
    },
  );

  // The bare-origin convenience: a browser landing on / is a human looking
  // for the console — send them there (even unbuilt, /console's "run pnpm
  // build" 404 beats "route not found"). Machines never GET / with an html
  // Accept, so they keep the honest 404 from the app-wide arbiter.
  app.get('/', async (request, reply) => {
    if (request.headers.accept?.includes('text/html')) {
      return reply.redirect('/console/');
    }
    return reply.callNotFound();
  });

  if (consoleDistDir) {
    await app.register(
      async (scope) => {
        await scope.register(fastifyStatic, { root: consoleDistDir });
        // SPA fallback: the router owns paths under /console, so any GET
        // that matches no file is a client-side route — serve the app and
        // let it resolve. Everything else keeps the honest 404.
        scope.setNotFoundHandler((request, reply) => {
          if (request.method === 'GET') {
            return reply.sendFile('index.html');
          }
          reply.code(404).send({
            message: `route ${request.method} ${request.url} not found`,
          });
        });
      },
      { prefix: '/console' },
    );
  } else {
    app.get('/console', async (_request, reply) =>
      reply.code(404).send({
        message:
          'web console not available: packages/console/dist was not found at startup — run `pnpm build` first',
      }),
    );
  }
};
