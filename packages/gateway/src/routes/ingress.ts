import { httpError } from '@dormice/server/http-error';
import {
  getIngressResponseSchema,
  setIngressRequestSchema,
  setIngressResponseSchema,
} from '@dormice/shared';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { type Ingress, UnmanagedIngressFileError } from '../ingress';

export interface IngressRoutesOptions {
  /** Present exactly when DORMICE_INGRESS_FILE is set (the archiver precedent). */
  ingress?: Ingress;
}

/**
 * The fleet's front door, over the wire: bind a domain from the console
 * (or SDK) instead of hand-editing a Caddyfile over SSH. Without a managed
 * ingress the read is honest ({ managed: false }) and the write refuses
 * with the reason — never a silent no-op. Behind the admin gate (design
 * record #9): an automation key must not be able to rewrite the fleet's
 * Caddyfile.
 */
export const ingressRoutes: FastifyPluginAsyncZod<
  IngressRoutesOptions
> = async (app, { ingress }) => {
  app.post(
    '/getIngress',
    {
      schema: {
        response: { 200: getIngressResponseSchema },
      },
    },
    async () => (ingress ? ingress.status() : { managed: false, domains: [] }),
  );

  app.post(
    '/setIngress',
    {
      schema: {
        body: setIngressRequestSchema,
        response: { 200: setIngressResponseSchema },
      },
    },
    async (request) => {
      if (!ingress) {
        throw httpError(
          400,
          'this gateway manages no reverse proxy — set DORMICE_INGRESS_FILE in its env (install.sh sets up Caddy and points it at /etc/caddy/Caddyfile), or configure your proxy directly',
        );
      }
      const previous = ingress.domains();
      try {
        await ingress.setDomains(request.body.domains);
      } catch (error) {
        if (error instanceof UnmanagedIngressFileError) {
          throw httpError(409, error.message);
        }
        throw httpError(
          500,
          error instanceof Error ? error.message : String(error),
        );
      }
      // The file (not the request) is the truth to report and to log:
      // read back what setDomains actually wrote (lowercased, deduped).
      const domains = ingress.domains();
      const changes = [
        ...domains
          .filter((domain) => !previous.includes(domain))
          .map((domain) => `bound ${domain}`),
        ...previous
          .filter((domain) => !domains.includes(domain))
          .map((domain) => `unbound ${domain}`),
      ];
      request.log.info(
        { changes, domains },
        `ingress updated: ${changes.join(', ') || 'domains unchanged'} — now serving ${
          domains.length ? domains.join(', ') : 'plain-HTTP IP access only'
        }`,
      );
      return { domains };
    },
  );
};
