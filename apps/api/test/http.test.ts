import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, expect, it } from 'vitest';
import { Agent, FormData, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import { z } from 'zod';
import { circuitBreaker } from '../src/integrations/circuit-breaker';
import { postJson } from '../src/integrations/http';

// Over a real socket: MockAgent does not serialise bodies, so it accepts forms that undici refuses to send.
const before = getGlobalDispatcher();
setGlobalDispatcher(new Agent());
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c);
  if (req.url === '/html') return void res.writeHead(411, { 'content-type': 'text/html' }).end('<h1>Length Required</h1>');
  if (req.url === '/image') return void res.writeHead(200, { 'content-type': 'image/png' }).end(Buffer.from([0, 255, 1]));
  const form = await new Response(Buffer.concat(chunks), { headers: { 'content-type': req.headers['content-type']! } }).formData();
  const f = form.get('files') as File;
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ name: f.name, type: f.type, bytes: [...new Uint8Array(await f.arrayBuffer())], text: form.get('text') }));
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
afterAll(() => (setGlobalDispatcher(before), server.close()));

const breaker = circuitBreaker('test');

it('sends FormData as multipart, file bytes intact', async () => {
  const form = new FormData();
  form.append('files', new Blob([new Uint8Array([255, 216, 0, 10])], { type: 'image/jpeg' }), 'photo-1.jpg');
  form.append('text', 'घी');
  expect(await postJson(`${base}/form`, { breaker, body: form, response: z.unknown() })).toEqual({ name: 'photo-1.jpg', type: 'image/jpeg', bytes: [255, 216, 0, 10], text: 'घी' });
});

it('keeps an error page that is not JSON, out of reach of loggers', async () => {
  const err: any = await postJson(`${base}/html`, { breaker, body: {}, response: z.unknown() }).catch((e) => e);
  expect(err.body).toEqual({ message: '<h1>Length Required</h1>' });
  expect(Object.keys(err)).not.toContain('body');
});

it('turns a raw image reply into base64', async () => {
  expect(await postJson(`${base}/image`, { breaker, body: {}, response: z.unknown() })).toEqual({ image_base64: 'AP8B', mime_type: 'image/png' });
});
