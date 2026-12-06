import { createReadStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { extname, join, normalize, resolve } from 'node:path';

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.woff2': 'font/woff2',
  '.xml': 'application/xml; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
};

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

export interface StaticSite {
  readonly origin: string;
  readonly close: () => Promise<void>;
}

/**
 * Serves a built `dist/` the way a static host does: `/a/` -> `a/index.html`, `/a` -> 301 to
 * `/a/` when that directory has an index, and a 404 status with `404.html` for anything else.
 */
export async function serveStatic(root: string): Promise<StaticSite> {
  const base = resolve(root);
  const server: Server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost');
      const path = normalize(decodeURIComponent(url.pathname));
      const target = join(base, path);
      if (!target.startsWith(base)) {
        response.writeHead(400).end();
        return;
      }
      let file: string | undefined;
      if (path.endsWith('/')) {
        if (await isFile(join(target, 'index.html'))) file = join(target, 'index.html');
      } else if (await isFile(target)) {
        file = target;
      } else if (await isFile(join(target, 'index.html'))) {
        response.writeHead(301, { location: `${url.pathname}/${url.search}` }).end();
        return;
      }
      const status = file === undefined ? 404 : 200;
      const body = file ?? join(base, '404.html');
      response.writeHead(status, {
        'content-type': TYPES[extname(body)] ?? 'application/octet-stream',
      });
      createReadStream(body).pipe(response);
    })();
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
  const { port } = address;
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
