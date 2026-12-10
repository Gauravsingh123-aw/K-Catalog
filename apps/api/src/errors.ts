import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';
import { hasZodFastifySchemaValidationErrors } from 'fastify-type-provider-zod';
import { errorCodes, type ErrorCode, type Problem } from '@kisan/contracts';

export class AppError extends Error {
  constructor(public code: ErrorCode, public detail?: string) {
    super(code);
  }
}

function send(reply: FastifyReply, code: ErrorCode, extra: Pick<Problem, 'detail' | 'fields'> = {}) {
  const { status, title } = errorCodes[code];
  const body: Problem = { type: `urn:kisan:error:${code}`, title, status, code, ...extra };
  return reply.status(status).type('application/problem+json').send(body);
}

export function errorHandler(err: FastifyError, req: FastifyRequest, reply: FastifyReply) {
  if (err instanceof AppError) return send(reply, err.code, err.detail ? { detail: err.detail } : {});
  if (hasZodFastifySchemaValidationErrors(err)) {
    const fields = Object.fromEntries(err.validation.map((v) => [v.instancePath.slice(1).replaceAll('/', '.') || '_body', v.message ?? 'invalid']));
    return send(reply, 'VALIDATION_FAILED', { fields });
  }
  req.log.error({ err }, 'unhandled error');
  return send(reply, 'INTERNAL');
}

export function notFoundHandler(_req: FastifyRequest, reply: FastifyReply) {
  return send(reply, 'NOT_FOUND');
}
