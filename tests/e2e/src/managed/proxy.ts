// A test-controlled hop between the runtime and the control plane. It forwards every request
// unchanged, and on demand rewrites what the runtime receives: the model of a compromised network
// path or control-plane edge. Integrity comes from the SLH-DSA signatures, not the transport
// (ADR-0010), so the runtime must refuse anything it changes. While the control plane is down the
// proxy drops the connection, as an unreachable host would.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

/** What the proxy does to `GET /api/v1/runtime/snapshots/latest` answers. */
export type ProxyMode =
  /** Forward unchanged. */
  | 'pass'
  /** Extend the signed snapshot's lease by 30 days (a forged lease extension). */
  | 'extend-lease'
  /**
   * Drop every connection without an answer: the control plane is unreachable from this runtime
   * only, which keeps serving the generation it has (a stale instance).
   */
  | 'hold';

const SNAPSHOTS_LATEST = '/api/v1/runtime/snapshots/latest';
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'transfer-encoding',
  'content-length',
  'content-encoding',
  'host',
]);

export class ControlPlaneProxy {
  mode: ProxyMode = 'pass';
  /** How many answers the proxy changed. */
  tampered = 0;
  /** Request paths seen, in order (for assertions on what the runtime asked for). */
  readonly seen: string[] = [];
  private server: Server | undefined;

  private readonly upstream: string;

  constructor(upstream: string) {
    this.upstream = upstream;
  }

  /** Starts listening on 127.0.0.1 (`port` 0: any free port); returns the base URL. */
  async start(port = 0): Promise<string> {
    const server = createServer((request, response) => {
      this.handle(request, response).catch(() => response.socket?.destroy());
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
    this.server = server;
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('proxy has no port');
    return `http://127.0.0.1:${address.port}`;
  }

  async close(): Promise<void> {
    const server = this.server;
    if (server === undefined) return;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const requestBody = await new Promise<Buffer>((resolve, reject) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => resolve(Buffer.concat(chunks)));
      request.on('error', reject);
    });
    const path = request.url ?? '/';
    this.seen.push(`${request.method} ${path}`);
    if (this.mode === 'hold') {
      response.socket?.destroy();
      return;
    }
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined || HOP_BY_HOP.has(name)) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const method = request.method ?? 'GET';
    let upstream: Response;
    try {
      upstream = await fetch(`${this.upstream}${path}`, {
        method,
        headers,
        ...(method === 'GET' || method === 'HEAD' ? {} : { body: requestBody }),
        redirect: 'manual',
        signal: AbortSignal.timeout(60_000),
      });
    } catch {
      // The control plane is down: look like it to the runtime (no HTTP answer at all).
      response.socket?.destroy();
      return;
    }
    let body: Buffer = Buffer.from(await upstream.arrayBuffer());
    if (this.mode === 'extend-lease' && path === SNAPSHOTS_LATEST && upstream.status === 200) {
      body = extendLease(body);
      this.tampered += 1;
    }
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!HOP_BY_HOP.has(name)) out[name] = value;
    });
    out['content-length'] = String(body.length);
    response.writeHead(upstream.status, out);
    response.end(body);
  }
}

/** The sync response with the snapshot payload's `notAfter` moved 30 days ahead, signature kept. */
function extendLease(bytes: Buffer): Buffer {
  const sync: unknown = JSON.parse(bytes.toString('utf8'));
  const snapshot = isObject(sync) ? sync['snapshot'] : undefined;
  const payload = isObject(snapshot) ? snapshot['payload'] : undefined;
  if (!isObject(payload) || typeof payload['notAfter'] !== 'string') return bytes;
  const notAfter = new Date(payload['notAfter']);
  notAfter.setUTCDate(notAfter.getUTCDate() + 30);
  payload['notAfter'] = notAfter.toISOString().replace(/\.\d{3}Z$/, 'Z');
  return Buffer.from(JSON.stringify(sync));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
