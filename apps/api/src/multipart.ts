import type { FastifyInstance } from 'fastify';
import { AppError } from './errors';

// Lets the routes of this plugin take multipart/form-data, parsed by Node's built-in FormData parser.
// The body becomes a plain object for the zod schema: a file part is added to an array under its name as
// { type, data }, a text part is a string, or the parsed value when it is a JSON object or array.
// So one schema covers both a JSON request and a multipart one.
// ponytail: the whole body is held in memory (bounded by `limit`); signed-URL uploads replace this (CLAUDE.md mobile conventions).
export function multipart(app: FastifyInstance, limit: number) {
  app.addContentTypeParser('multipart/form-data', { parseAs: 'buffer', bodyLimit: limit }, async (req: { headers: Record<string, unknown> }, raw: string | Buffer) => {
    const form = await new Response(raw as Buffer<ArrayBuffer>, { headers: { 'content-type': String(req.headers['content-type']) } }).formData().catch(() => {
      throw new AppError('VALIDATION_FAILED', 'malformed multipart body');
    });
    const body: Record<string, unknown> = Object.create(null); // part names come from the caller
    for (const [name, v] of form) {
      if (typeof v === 'string') body[name] = jsonOrText(v);
      else {
        const files = Array.isArray(body[name]) ? (body[name] as unknown[]) : (body[name] = []);
        (files as unknown[]).push({ type: v.type, data: new Uint8Array(await v.arrayBuffer()) });
      }
    }
    return { ...body };
  });
}

function jsonOrText(v: string): unknown {
  if (!/^\s*[[{]/.test(v)) return v;
  try {
    return JSON.parse(v);
  } catch {
    return v; // the schema rejects it where an object was expected
  }
}
