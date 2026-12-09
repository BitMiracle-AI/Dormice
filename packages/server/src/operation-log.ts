import { AsyncLocalStorage } from 'node:async_hooks';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  OPERATION_CALLER_HEADER,
  OPERATION_CALLER_HMAC_CONTEXT,
} from '@dormice/shared';
import type {
  FastifyBaseLogger,
  FastifyInstance,
  FastifyRequest,
} from 'fastify';

export const operationLogger = new AsyncLocalStorage<FastifyBaseLogger>();

const operations = new Map([
  ['/acquireSandbox', 'acquire'],
  ['/execCommand', 'execCommand'],
  ['/readFile', 'readFile'],
  ['/readFiles', 'readFiles'],
  ['/writeFile', 'writeFile'],
  ['/writeFiles', 'writeFiles'],
]);

function callerOf(request: FastifyRequest, fleetToken: string): string {
  const header = request.headers[OPERATION_CALLER_HEADER];
  // Old gateways forward unfamiliar headers. Require the gateway's
  // signature even after fleet authentication, including during rollout.
  const match =
    typeof header === 'string'
      ? header.match(
          /^(fleet_token|console_session|api_key:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})\.([0-9a-f]{64})$/,
        )
      : null;
  const caller = match?.[1];
  const signature = match?.[2];
  if (caller === undefined || signature === undefined) return 'fleet_token';
  const expected = createHmac('sha256', fleetToken)
    .update(OPERATION_CALLER_HMAC_CONTEXT)
    .update(caller)
    .digest();
  return timingSafeEqual(Buffer.from(signature, 'hex'), expected)
    ? caller
    : 'fleet_token';
}

export function logSandboxOperations(
  app: FastifyInstance,
  fleetToken: string,
): void {
  const inspected = new WeakSet<FastifyRequest>();
  app.addHook('preHandler', (request, _reply, done) => {
    const operation = operations.get(request.routeOptions.url ?? '');
    if (operation === undefined) return done();
    // The auth hook and each operation's name schema have already passed.
    const { name: sandbox } = request.body as { name: string };
    request.log = request.log.child({
      sandbox,
      caller: callerOf(request, fleetToken),
      operation,
    });
    inspected.add(request);
    // The executor's existing batch and provisioning lines use this same
    // logger, even across queue waits and overlapping operations.
    operationLogger.run(request.log, done);
  });
  app.addHook('onResponse', async (request, reply) => {
    if (!inspected.has(request)) return;
    request.log.info(
      {
        statusCode: reply.statusCode,
        elapsedMs: Math.round(reply.elapsedTime),
      },
      'sandbox.operation',
    );
  });
}
