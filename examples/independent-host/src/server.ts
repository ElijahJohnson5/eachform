// The host's web server: plain node:http, standing in for an existing app. Eachform adds one route
// (the slot route) and one script on the job page.
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { sessionUser, signIn } from './app.ts';
import { eachform } from './eachform.ts';

const port = Number(process.env['PORT'] ?? 3310);
const origin = process.env['APP_ORIGIN'] ?? `http://127.0.0.1:${port}`;
const clientScript = new URL('../public/client.js', import.meta.url);

// --- Eachform glue: node:http <-> Fetch, for the SDK's framework-neutral handler ---------------
function toFetchRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    for (const item of Array.isArray(value) ? value : [value ?? '']) headers.append(name, item);
  }
  const init: RequestInit = { method: req.method ?? 'GET', headers };
  if (req.method === 'POST') {
    init.body = Readable.toWeb(req);
    init.duplex = 'half';
  }
  return new Request(new URL(req.url ?? '/', origin), init);
}

async function sendFetchResponse(res: ServerResponse, response: Response): Promise<void> {
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}
// ------------------------------------------------------------------------------------------------

function send(res: ServerResponse, status: number, type: string, body: string | Buffer): void {
  res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' });
  res.end(body);
}

function jobPage(jobId: string, userId: string): string {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>Job ${jobId} - Acme Jobs</title></head>
  <body>
    <main>
      <h1>Job ${jobId}</h1>
      <p id="signed-in">Signed in as ${userId}</p>
      <aside id="job-sidebar" data-job-id="${jobId}"></aside>
    </main>
    <script type="module" src="/assets/client.js"></script>
  </body>
</html>
`;
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', origin);
  if (req.method === 'POST' && url.pathname === '/api/eachform/slots') {
    return sendFetchResponse(res, await eachform.handleSlotRequest(toFetchRequest(req)));
  }
  if (req.method !== 'GET') return send(res, 405, 'text/plain', 'method not allowed\n');
  if (url.pathname === '/login') {
    const sessionId = signIn(url.searchParams.get('as') ?? '');
    if (sessionId === undefined) return send(res, 403, 'text/plain', 'unknown user\n');
    res.writeHead(303, {
      location: '/',
      'set-cookie': `sid=${sessionId}; Path=/; HttpOnly; SameSite=Lax`,
    });
    return void res.end();
  }
  if (url.pathname === '/') {
    const user = sessionUser(req.headers.cookie);
    return send(res, 200, 'text/plain', user ? `Signed in as ${user.id}\n` : 'Acme Jobs\n');
  }
  if (url.pathname === '/assets/client.js') {
    return send(res, 200, 'text/javascript', await readFile(clientScript));
  }
  const jobId = /^\/jobs\/([a-z0-9-]{1,64})$/.exec(url.pathname)?.[1];
  if (jobId !== undefined) {
    const user = sessionUser(req.headers.cookie);
    if (user === undefined) return send(res, 401, 'text/plain', 'sign in first\n');
    return send(res, 200, 'text/html; charset=utf-8', jobPage(jobId, user.id));
  }
  return send(res, 404, 'text/plain', 'not found\n');
}

createServer((req, res) => {
  route(req, res).catch((error: unknown) => {
    console.error(error);
    if (!res.headersSent) send(res, 500, 'text/plain', 'internal error\n');
    else res.destroy();
  });
}).listen(port, '127.0.0.1', () => {
  console.warn(`acme-jobs listening on ${origin}`);
});
