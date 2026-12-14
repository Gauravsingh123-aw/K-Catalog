import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { errorCodes, type ErrorCode, type Problem } from '@kisan/contracts';
import { HttpStatusError } from './integrations/http';

export class AppError extends Error {
  // `cause`: the DigiCatalog failure behind this error; its reply goes to the app as `error`.
  constructor(public code: ErrorCode, public detail?: string, public fields?: Record<string, string>, cause?: unknown) {
    super(code, { cause });
  }
}

// The reply may sit one level down: DgSessionExpiredError wraps the refused refresh.
function upstreamError(e: unknown): Problem['error'] {
  if (e instanceof HttpStatusError) return e.body;
  return e instanceof Error ? upstreamError(e.cause) : undefined;
}

function send(reply: FastifyReply, code: ErrorCode, extra: Pick<Problem, 'detail' | 'fields' | 'error'> = {}) {
  const { status, title } = errorCodes[code];
  const body: Problem = { type: `urn:kisan:error:${code}`, title, status, code, ...extra };
  return reply.status(status).type('application/problem+json').send(body);
}

export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof AppError) return send(reply, err.code, { detail: err.detail, fields: err.fields, error: upstreamError(err) }); // JSON drops the undefined ones
  if (hasZodFastifySchemaValidationErrors(err)) {
    const fields = Object.fromEntries(err.validation.map((v) => [v.instancePath.slice(1).replaceAll('/', '.') || '_body', v.message ?? 'invalid']));
    return send(reply, 'VALIDATION_FAILED', { fields });
  }
  // Fastify's own body errors: too large, malformed JSON, unsupported content type.
  if (err.statusCode === 413) return send(reply, 'PAYLOAD_TOO_LARGE');
  if (err.statusCode && err.statusCode >= 400 && err.statusCode < 500) return send(reply, 'VALIDATION_FAILED', { detail: err.message });
  req.log.error({ err }, 'unhandled error');
  return send(reply, 'INTERNAL');
}

export function notFoundHandler(_req: FastifyRequest, reply: FastifyReply) {
  return send(reply, 'NOT_FOUND');
}
