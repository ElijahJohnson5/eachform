/**
 * Runs one Studio relay case (`studio.json`) against `@eachform/server`: a server built from the
 * case's registrations with the Studio relay (`createStudioHandlers`) talking to a scripted
 * control plane on 127.0.0.1 and a scripted authoring engine, then one browser request to
 * `eachform.handler`. Returns what was observed: the answer (JSON, or a turn's Server-Sent
 * Events), every control-plane request and every engine call.
 */

import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

import type { EachformServer } from '@eachform/server';
import { createStudioHandlers } from '@eachform/server/studio';
import type { AuthoringConversation, StudioAuthoring } from '@eachform/server/studio';

import { registrations } from './fixtures.ts';
import type { SessionContext } from './fixtures.ts';
import { APP_ORIGIN } from './operations.ts';
import { serverFor } from './registrations.ts';

/** The broker token the relay exchanges for sessions. */
export const BROKER_TOKEN = 'broker-token-1';

/** One scripted control-plane answer (`path` below `/api/v1/studio/`). */
export interface ControlPlaneAnswer {
  readonly method: 'GET' | 'POST';
  readonly path: string;
  readonly status?: number;
  readonly json?: unknown;
}

/** The scripted engine: what it says of itself and how it answers. */
export interface ScriptedEngine {
  readonly places: readonly string[];
  /** The view of any conversation. */
  readonly view: Readonly<Record<string, unknown>>;
  /** A model turn: its events, then its answer. */
  readonly turn?: { readonly events: readonly unknown[]; readonly response: unknown };
  readonly edit?: unknown;
  readonly rebase?: unknown;
  readonly candidate?: unknown;
}

export interface StudioCase {
  readonly name: string;
  readonly registrations: string;
  readonly context: SessionContext;
  readonly studio: {
    readonly canPublish: boolean;
    /** Whether the author may draft (default: yes). */
    readonly canDraft?: boolean;
    /** Authoring on, with this engine. */
    readonly engine?: ScriptedEngine;
    readonly features?: readonly string[] | null;
    readonly blank?: boolean;
    /** Live preview on (this server's own). */
    readonly preview?: boolean;
  };
  /** The session exchange's answer when it refuses (default: a fresh token each time). */
  readonly sessions?: { readonly status: number };
  readonly controlPlane: readonly ControlPlaneAnswer[];
  readonly call: {
    readonly method: string;
    readonly path: string;
    readonly headers: Readonly<Record<string, string>>;
    readonly json?: unknown;
    readonly text?: string;
  };
  readonly expect?: StudioExpect;
}

export interface StudioExpect {
  readonly response: {
    readonly status: number;
    readonly headers: Readonly<Record<string, string>>;
    readonly json?: unknown;
    /** A turn's Server-Sent Events, in order. */
    readonly events?: readonly { id: number; event: string; data: unknown }[];
  };
  /** `auth`: `broker` (the session exchange), `session` (a token it issued) or `other`. */
  readonly controlPlaneRequests: readonly unknown[];
  readonly engineCalls: readonly unknown[];
}

export interface StudioSuite {
  readonly description: string;
  readonly server: { readonly allowedOrigins: readonly string[] };
  readonly cases: readonly StudioCase[];
}

export interface StudioObserved {
  readonly response: StudioExpect['response'];
  readonly controlPlaneRequests: readonly unknown[];
  readonly engineCalls: readonly unknown[];
  /** Control-plane requests the script had no answer for. */
  readonly unexpected: number;
}

/** A JSON copy (drops `undefined` members). */
function plain(value: unknown): unknown {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

function answer(response: ServerResponse, status: number, json: unknown): void {
  response.writeHead(status, { 'content-type': 'application/json' });
  response.end(json === undefined ? '' : JSON.stringify(json));
}

/** The scripted control plane: answers in script order, records every request. */
async function startControlPlane(test: StudioCase) {
  const requests: unknown[] = [];
  const used = new Set<number>();
  const tokens = new Set<string>();
  let unexpected = 0;
  const server = createServer((request, response) => {
    void bodyOf(request).then((text) => {
      const path = (request.url ?? '').replace(/^\/api\/v1\/studio\//u, '');
      const token = (request.headers.authorization ?? '').replace(/^Bearer /u, '');
      const auth = token === BROKER_TOKEN ? 'broker' : tokens.has(token) ? 'session' : 'other';
      requests.push({
        method: request.method,
        path,
        auth,
        ...(text === '' ? {} : { json: JSON.parse(text) }),
      });
      if (request.method === 'POST' && path === 'sessions') {
        if (test.sessions) return answer(response, test.sessions.status, { code: 'refused' });
        const issued = `session-token-${tokens.size + 1}`;
        tokens.add(issued);
        return answer(response, 201, { token: issued, expiresIn: 60 });
      }
      const index = test.controlPlane.findIndex(
        (candidate, at) =>
          !used.has(at) && candidate.method === request.method && candidate.path === path,
      );
      const next = test.controlPlane[index];
      if (!next) {
        unexpected += 1;
        return answer(response, 500, { code: 'unscripted' });
      }
      used.add(index);
      return answer(response, next.status ?? 200, next.json);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') throw new TypeError('no port');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    unexpected: () => unexpected,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** A scripted answer, as the engine's type: the cases hold them as data. */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- the call site names the type
function scripted<T>(value: unknown): T {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- scripted answers, as data
  return value as T;
}

/** The scripted engine as a `StudioAuthoring`, recording each call as `{ op, input }`. */
function scriptedEngine(
  script: ScriptedEngine,
  pins: { catalog: string; contract: string },
  calls: unknown[],
): StudioAuthoring {
  const record = (op: string, input: unknown) => calls.push(plain({ op, input }));
  return {
    pins,
    places: script.places,
    view(conversation: AuthoringConversation) {
      record('view', { conversation });
      return scripted(script.view);
    },
    async respond({ conversation, message, expectedVersion, place, onEvent }) {
      record('respond', { conversation, message, expectedVersion, ...(place ? { place } : {}) });
      for (const event of script.turn?.events ?? []) onEvent?.(scripted(event));
      return scripted(script.turn?.response);
    },
    edit(input) {
      record('edit', input);
      return scripted(script.edit);
    },
    rebase(input) {
      record('rebase', input);
      return scripted(script.rebase);
    },
    prepareCandidate(input) {
      record('candidate', input);
      return scripted(script.candidate);
    },
  };
}

/** A turn's Server-Sent Events (keep-alive comments dropped). */
export function parseEvents(text: string): { id: number; event: string; data: unknown }[] {
  return text
    .split('\n\n')
    .filter((frame) => frame.trim() !== '' && !frame.startsWith(':'))
    .map((frame) => {
      const fields = new Map(
        frame.split('\n').map((line) => {
          const at = line.indexOf(': ');
          return [line.slice(0, at), line.slice(at + 2)] as const;
        }),
      );
      return {
        id: Number(fields.get('id')),
        event: fields.get('event') ?? '',
        data: JSON.parse(fields.get('data') ?? 'null'),
      };
    });
}

/** Waits until `count()` has not changed for 150 ms (work after the answer, e.g. a cancel). */
export async function settle(count: () => number): Promise<void> {
  let last = -1;
  while (last !== count()) {
    last = count();
    // oxlint-disable-next-line no-await-in-loop -- polling in real time
    await new Promise((resolve) => setTimeout(resolve, 150));
  }
}

/** The response headers a case records. */
const RECORDED = [
  'content-type',
  'cache-control',
  'x-content-type-options',
  'x-accel-buffering',
  'allow',
];

/** Runs `test` of `suite` and returns what happened. */
export async function runStudio(suite: StudioSuite, test: StudioCase): Promise<StudioObserved> {
  const controlPlane = await startControlPlane(test);
  const engineCalls: unknown[] = [];
  let server: EachformServer | undefined;
  try {
    const built: EachformServer = serverFor(registrations(test.registrations), {
      resolveContext: () => test.context,
      slotRoute: { allowedOrigins: suite.server.allowedOrigins },
      studio: {
        handlers: () => {
          const { engine, features, blank, preview } = test.studio;
          const pins = {
            catalog: built.exportCatalog().digest,
            contract: built.exportContract().digest,
          };
          return createStudioHandlers({
            allowedOrigin: APP_ORIGIN,
            controlPlane: { url: controlPlane.url, brokerToken: BROKER_TOKEN },
            resolveAuthor: async () =>
              test.context === null
                ? null
                : {
                    context: test.context,
                    canPublish: test.studio.canPublish,
                    ...(test.studio.canDraft === undefined
                      ? {}
                      : { canDraft: test.studio.canDraft }),
                  },
            ...(engine ? { authoring: scriptedEngine(engine, pins, engineCalls) } : {}),
            ...(features ? { authoringFeatures: features } : {}),
            ...(blank ? { authoringBlank: true } : {}),
            ...(preview ? { preview: built.studioPreview } : {}),
          });
        },
      },
    });
    server = built;
    const { method, path, headers, json, text } = test.call;
    const body = text ?? (json === undefined ? undefined : JSON.stringify(json));
    const response = await built.handler(
      new Request(`${APP_ORIGIN}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }),
    );
    const raw = await response.text();
    const recorded = Object.fromEntries(
      RECORDED.flatMap((name) => {
        const value = response.headers.get(name);
        return value === null ? [] : [[name, value]];
      }),
    );
    const stream = (response.headers.get('content-type') ?? '').startsWith('text/event-stream');
    await settle(() => controlPlane.requests.length + engineCalls.length);
    return {
      response: {
        status: response.status,
        headers: recorded,
        ...(stream ? { events: parseEvents(raw) } : { json: JSON.parse(raw) }),
      },
      controlPlaneRequests: [...controlPlane.requests],
      engineCalls: [...engineCalls],
      unexpected: controlPlane.unexpected(),
    };
  } finally {
    server?.close();
    await controlPlane.close();
  }
}
