//
//  dev-server.ts — run the API locally without the Vercel CLI.
//
//  Run:  npm run dev        (serves http://localhost:3000, what the app's Debug build calls)
//
//  It loads `backend/.env`, applies the rewrites in vercel.json, and calls the same
//  handler files Vercel deploys, through a small shim of Vercel's req/res helpers.
//  It exists so the test world runs with no Vercel login and no network beyond the
//  dev database. `vercel dev` still works where the CLI is logged in.
//
import { config } from 'dotenv';
config({ path: '.env', override: true });

import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const PORT = Number(process.env.PORT ?? 3000);
// npm runs scripts from the package root, which is backend/.
const ROOT = resolve(process.cwd());
const rewrites: { source: string; destination: string }[] =
  JSON.parse(readFileSync(join(ROOT, 'vercel.json'), 'utf8')).rewrites ?? [];

function route(pathname: string): { file: string | null; query: Record<string, string> } {
  const rewrite = rewrites.find((r) => r.source === pathname);
  const target = new URL(rewrite?.destination ?? pathname, 'http://local');
  const query = Object.fromEntries(target.searchParams);
  const base = join(ROOT, target.pathname);
  const file = [`${base}.ts`, join(base, 'index.ts')].find((f) => f.startsWith(join(ROOT, 'api')) && existsSync(f));
  return { file: file ?? null, query };
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function vercelResponse(res: ServerResponse) {
  const shim = res as ServerResponse & Record<string, unknown>;
  shim.status = (code: number) => ((res.statusCode = code), shim);
  shim.json = (body: unknown) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(body));
    return shim;
  };
  shim.send = (body: unknown) => {
    res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
    return shim;
  };
  shim.redirect = (codeOrUrl: number | string, url?: string) => {
    res.statusCode = typeof codeOrUrl === 'number' ? codeOrUrl : 307;
    res.setHeader('location', typeof codeOrUrl === 'string' ? codeOrUrl : (url ?? '/'));
    res.end();
    return shim;
  };
  return shim;
}

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://localhost:${PORT}`);
  const { file, query } = route(url.pathname);
  if (!file) {
    res.statusCode = 404;
    return res.end(JSON.stringify({ code: 'INVALID_REQUEST', message: `No route for ${url.pathname}` }));
  }
  const request = req as IncomingMessage & Record<string, unknown>;
  request.query = { ...Object.fromEntries(url.searchParams), ...query };
  request.body = await readBody(req);
  request.cookies = {};
  try {
    const handler = (await import(pathToFileURL(file).href)).default;
    await handler(request, vercelResponse(res));
  } catch (err) {
    console.error(`${req.method} ${url.pathname} crashed:`, err);
    if (!res.headersSent) res.statusCode = 500;
    res.end();
  }
  console.log(`${req.method} ${url.pathname} → ${res.statusCode}`);
}).listen(PORT, () => {
  console.log(`API on http://localhost:${PORT} (test world ${process.env.TEST_WORLD === '1' ? 'on' : 'off'})`);
});
