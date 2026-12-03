/**
 * One HTTPS request through a `node:https` agent, returned as a Web `Response`. The runtime client
 * uses it for `https:` runtime URLs because the global `fetch` cannot take TLS options (minimum
 * version, groups, CA) without an undici dependency. Redirects are not followed.
 */

import { request } from 'node:https';
import type { Agent } from 'node:https';
import { Readable } from 'node:stream';

export interface HttpsRequestInit {
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Uint8Array;
  readonly signal: AbortSignal;
}

/**
 * Rejects on connection, TLS or abort errors, like `fetch`. The response body stream errors if
 * the connection fails or the signal fires while it is being read.
 */
export function httpsRequest(url: string, init: HttpsRequestInit, agent: Agent): Promise<Response> {
  return new Promise((resolve, reject) => {
    const outgoing = request(
      url,
      { method: init.method, headers: init.headers, agent, signal: init.signal },
      (incoming) => {
        const headers = new Headers();
        for (const [name, value] of Object.entries(incoming.headers)) {
          if (Array.isArray(value)) for (const item of value) headers.append(name, item);
          else if (value !== undefined) headers.set(name, value);
        }
        const status = incoming.statusCode ?? 0;
        const body =
          status === 204 || status === 304
            ? null
            : (Readable.toWeb(incoming) as ReadableStream<Uint8Array>);
        try {
          resolve(new Response(body, { status, headers }));
        } catch (error) {
          incoming.destroy();
          reject(error instanceof Error ? error : new Error('invalid response'));
        }
      },
    );
    outgoing.on('error', reject);
    outgoing.end(init.body ? Buffer.from(init.body) : undefined);
  });
}
