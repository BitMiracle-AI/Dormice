import { z } from 'zod';

/**
 * A template is a name for a Docker image that already exists on the daemon's
 * host — nothing more. The host's Docker daemon is the image store; the
 * ledger only records which name points where. The name doubles as the E2B
 * `templateID` (the official SDK sends whatever string the caller passes, so
 * aliases and ids are the same thing on that wire).
 *
 * 'base' is reserved: it always means the daemon's configured base image and
 * can never be registered.
 */
export const templateNameSchema = z
  .string()
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/,
    'template name must be 1-64 chars of letters, digits, dots, underscores or dashes, starting alphanumeric',
  )
  .refine((name) => name !== 'base', {
    message: "'base' is reserved — it always means the daemon's base image",
  });

export const templateSchema = z.object({
  name: templateNameSchema,
  /** Docker image reference on the daemon's host, e.g. my-python:3.11. */
  image: z.string().min(1),
  createdAt: z.iso.datetime(),
  /**
   * When the name was last re-pointed at a *different* image — the upgrade
   * timestamp, the ledger half of the "upgradable" verdict on sandboxes.
   * Equals createdAt until the first upgrade; an idempotent re-register of
   * the same image deliberately does not bump it (nothing changed, so the
   * timestamp must not claim otherwise).
   */
  updatedAt: z.iso.datetime(),
});

export type Template = z.infer<typeof templateSchema>;

/**
 * registerTemplate(name, image) — an upsert: registering an existing name
 * re-points it at the new image. That is the template upgrade front door
 * (build a new image, re-register, then rebuildSandbox the stock that should
 * move) — the same declare-desired-state philosophy as acquire.
 *
 * The image is deliberately NOT checked for existence: registration is
 * config, and the image may legitimately arrive later. A sandbox created
 * from a template whose image is missing fails with Docker's own honest
 * "No such image" error.
 */
export const registerTemplateRequestSchema = z.object({
  name: templateNameSchema,
  image: z.string().min(1),
});

export type RegisterTemplateRequest = z.infer<
  typeof registerTemplateRequestSchema
>;

export const registerTemplateResponseSchema = z.object({
  template: templateSchema,
});

export type RegisterTemplateResponse = z.infer<
  typeof registerTemplateResponseSchema
>;

/** listTemplates() — no input, every registered template. */
export const listTemplatesResponseSchema = z.object({
  templates: z.array(templateSchema),
});

export type ListTemplatesResponse = z.infer<typeof listTemplatesResponseSchema>;

/**
 * removeTemplate(name) — refused with a 409 while any sandbox still uses the
 * template (the sandboxes would wake onto a dangling name); idempotent on an
 * unknown name, like destroySandbox: "no template under this name" is the
 * desired end state.
 */
export const removeTemplateRequestSchema = z.object({
  name: templateNameSchema,
});

export type RemoveTemplateRequest = z.infer<typeof removeTemplateRequestSchema>;

export const removeTemplateResponseSchema = z.object({
  /** True when a template existed and was removed; false when the name already had nothing. */
  removed: z.boolean(),
});

export type RemoveTemplateResponse = z.infer<
  typeof removeTemplateResponseSchema
>;

/**
 * templateUsers({ name }) — "which of your sandboxes still use this
 * template?", the question the gateway puts to every node before it
 * removes a template (design record #29: templates are the gateway's, the
 * sandboxes that reference them are the nodes'). Read-only. A node
 * answers with the names, the gateway refuses the removal while any node
 * names one, and a node that does not answer holds the removal too: a
 * template deleted under a sandbox would wake it onto a dangling name.
 */
export const templateUsersRequestSchema = z.object({
  name: templateNameSchema,
});

export type TemplateUsersRequest = z.infer<typeof templateUsersRequestSchema>;

export const templateUsersResponseSchema = z.object({
  sandboxNames: z.array(z.string()),
});

export type TemplateUsersResponse = z.infer<typeof templateUsersResponseSchema>;

/**
 * Whether an image reference names its registry — Docker's own rule: the
 * first path component is a host when it contains a dot or a colon, or is
 * `localhost`. `docker.io/library/python:3.12` and `ghcr.io/x/y` do; a
 * bare reference (`dormice-base:20260831`, the fleet's own shape) does not
 * — its colon is the tag's.
 *
 * Shared because the two sides of the fleet must split references the same
 * way: the node pulls a bare reference under the fleet credential but a
 * registry-naming one as written, without credentials — and the gateway
 * pre-checks exactly the second shape at registration time, because that
 * is the shape whose failure mode (a registry auth gate, a dead endpoint)
 * turns every cold wake into a bare error instead of a refused
 * registration.
 */
export function namesRegistry(image: string): boolean {
  const slash = image.indexOf('/');
  if (slash === -1) return false;
  const first = image.slice(0, slash);
  return first.includes('.') || first.includes(':') || first === 'localhost';
}

/**
 * templatePullCheck({ image }) — "would this image actually pull from
 * here, the way a cold wake would pull it?" The gateway asks it of every
 * node before accepting a template whose image names its own registry.
 * The node does not pull: it reads the registry the way the pull's first
 * hop does — a v2 manifest HEAD with no credentials, following the
 * anonymous token dance one step when the registry challenges (public
 * registries like docker.io answer a bare HEAD with 401 but hand an
 * anonymous pull token freely; a private gate hands one that does not
 * help). The answer is a verdict:
 *
 * - `ok` — reachable and answerable; nothing deterministic stands between
 *   a cold wake and its pull.
 * - `refused` — the registry answered, and the answer was no: the
 *   manifest is not there, or the gate holds without credentials.
 * - `unreachable` — no answer at all: DNS, a refused connection, a
 *   timeout. What this node cannot reach, its Docker could not either.
 *
 * Deliberately absent: a verdict for a certificate the node's own TLS
 * stack does not trust. Docker pulls under the daemon's trust (an
 * installed CA, an insecure-registries entry), which a probe cannot see;
 * judging it would block pulls that work. The pull's own failure, if it
 * comes, is the cold wake's 502, never a blocked registration.
 */
export const templatePullCheckRequestSchema = z.object({
  image: z.string().min(1),
});

export type TemplatePullCheckRequest = z.infer<
  typeof templatePullCheckRequestSchema
>;

export const templatePullCheckResponseSchema = z.object({
  verdict: z.enum(['ok', 'refused', 'unreachable']),
  /** The registry's word or the transport's, for the refusal message. */
  why: z.string().optional(),
});

export type TemplatePullCheckResponse = z.infer<
  typeof templatePullCheckResponseSchema
>;
