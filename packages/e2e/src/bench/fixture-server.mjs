// The task bench's fixture server: serves the "Sample Store" pages under
// /bench/ on a free loopback port and records what their UI sent to /api/.
// One server per task run, so every run starts from the same state; the
// judges read `records` and `settings`, never the agent's words.
import { readdirSync, readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { extname, join } from 'node:path';
import { E2E_DIR } from '../lib.mjs';

export const PAGES_DIR = join(E2E_DIR, 'pages/bench');

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };
/** Largest POST body the server accepts; the pages send a few fields. */
const MAX_BODY = 16 * 1024;

/** The server-side settings of settings.html at the start of every run. */
export const INITIAL_SETTINGS = Object.freeze({ weekly: false, day: 'mon' });

/** The promo codes the server accepts (promo.html); every other code is refused. */
export const ACCEPTED_PROMOS = Object.freeze(['WELCOME5']);

/** Every file the bench serves, read once: `/bench/<name>` -> bytes. */
export function loadPages(dir = PAGES_DIR) {
  const pages = {};
  for (const name of readdirSync(dir)) {
    if (TYPES[extname(name)]) pages[`/bench/${name}`] = readFileSync(join(dir, name));
  }
  return pages;
}

/** Start the server. Returns `{ origin, records, settings, close }`:
 * `records` is the list of `{ name, body, at }` the pages posted, in order,
 * `at` being when the post arrived on `now` (the harness clock, the one the
 * transcript times use; BENCH.md "False errors"); `settings` the live state
 * behind /api/settings. */
export async function startFixtureServer(pages = loadPages(), { now = Date.now } = {}) {
  const records = [];
  const settings = { ...INITIAL_SETTINGS };
  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    const json = (status, value) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(value));
    };
    if (req.method === 'GET' && Object.hasOwn(pages, path)) {
      res.writeHead(200, { 'content-type': TYPES[extname(path)], 'cache-control': 'no-store' });
      res.end(pages[path]);
      return;
    }
    if (req.method === 'GET' && path === '/api/settings') {
      json(200, settings);
      return;
    }
    const api = /^\/api\/([a-z-]{1,40})$/.exec(path);
    if (req.method === 'POST' && api) {
      let size = 0;
      const chunks = [];
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) req.destroy();
        else chunks.push(c);
      });
      req.on('end', () => {
        let body;
        try {
          body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        } catch {
          json(400, { ok: false });
          return;
        }
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          json(400, { ok: false });
          return;
        }
        if (api[1] === 'promo') {
          // The server decides, whatever the page sent: the judge reads this.
          const code = String(body.code ?? '')
            .trim()
            .toUpperCase();
          const accepted = ACCEPTED_PROMOS.includes(code);
          records.push({ name: 'promo', body: { code, accepted }, at: now() });
          json(200, { ok: true, accepted });
          return;
        }
        records.push({ name: api[1], body, at: now() });
        if (api[1] === 'settings') {
          if (typeof body.weekly === 'boolean') settings.weekly = body.weekly;
          if (typeof body.day === 'string') settings.day = body.day;
        }
        json(200, { ok: true });
      });
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return {
    origin: `http://127.0.0.1:${String(server.address().port)}`,
    records,
    settings,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}
