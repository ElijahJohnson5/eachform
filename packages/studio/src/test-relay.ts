// A scripted Studio relay for the package's DOM tests: `fetch` answers by method and path, and
// every request is recorded with its headers and body.

import { vi } from 'vitest';

import type { FeatureState } from './types.ts';

export interface RelayCall {
  readonly method: string;
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: unknown;
}

export interface RelayAnswer {
  readonly status?: number;
  readonly body?: unknown;
  /** Answers with this response as it is (a stream of turn events, say). */
  readonly raw?: Response;
}

export type RelayRoutes = Record<string, RelayAnswer | ((call: RelayCall) => RelayAnswer)>;

export const ENDPOINT = '/api/eachform/studio';

export const BOOTSTRAP = {
  appId: 'app_1',
  environmentId: 'env_1',
  tenantId: 'tenant_acme',
  actorId: 'user_ada',
  contractDigest: null,
  instance: 'instance-acme-ada',
  canPublish: true,
  authoring: { features: null },
};

export const EQUIPMENT: FeatureState = {
  feature: 'equipment-management',
  active: {
    version: '1.0.0',
    artifactDigest: 'sha256:aaaa',
    state: 'enabled',
    origin: null,
    observedGeneration: 3,
  },
  offers: [{ id: 'offer_1', version: '1.0.0', artifactDigest: 'sha256:aaaa', origin: null }],
  requests: [],
  history: [
    {
      version: '1.0.0',
      artifactDigest: 'sha256:aaaa',
      since: '2026-12-01T10:00:00Z',
      current: true,
    },
    {
      version: '0.9.0',
      artifactDigest: 'sha256:bbbb',
      since: '2026-11-20T10:00:00Z',
      current: false,
    },
  ],
};

export const ISSUES: FeatureState = {
  feature: 'customer-issue-tracking',
  active: null,
  offers: [{ id: 'offer_9', version: '1.0.0', artifactDigest: 'sha256:cccc', origin: null }],
  requests: [],
  history: [],
};

const REVIEW = {
  feature: 'equipment-management',
  version: '1.1.0',
  description: 'Track equipment.',
  pages: [
    {
      id: 'out-of-service',
      title: 'Out-of-service equipment',
      navigation: 'Equipment',
      audience: ['admin'],
    },
  ],
  collections: [],
  permissions: [],
  hostDecides: true,
};

/** A conversation with draft 1 (no sample data, so the preview stays out of the way). */
export function conversationView(
  overrides: { readonly candidates?: readonly unknown[]; readonly turnsLeft?: number } = {},
): unknown {
  return {
    conversation: {
      id: '0b9a4f8e-7c1d-4e2f-9a3b-5c6d7e8f9a0b',
      feature: 'equipment-management',
      version: 3,
      state: 'previewing',
      base: {
        version: '1.0.0',
        installedAt: '2026-12-01T10:00:00Z',
        artifactDigest: 'sha256:aaaa',
        origin: { kind: 'provider' },
      },
      current: true,
      turnsLeft: overrides.turnsLeft ?? 10,
    },
    notice: null,
    turns: [
      {
        seq: 1,
        from: 'admin',
        kind: 'message',
        text: 'List equipment out of service',
        options: [],
        details: [],
      },
      {
        seq: 2,
        from: 'studio',
        kind: 'draft',
        text: 'Draft 1 adds a page.',
        options: [],
        details: [],
      },
    ],
    installed: null,
    draft: {
      version: 1,
      planDigest: 'sha256:plan',
      preview: { feature: 'equipment-management', pages: [], fixtures: null },
      review: { ...REVIEW, uses: { resources: [], actions: [] } },
      changes: [{ kind: 'page_added', subject: 'out-of-service', before: null, after: null }],
      warnings: [],
    },
    candidates: overrides.candidates ?? [],
  };
}

/** Installs a fetch stub answering `routes` (`'GET features'`); unknown routes answer 404. */
export function stubRelay(routes: RelayRoutes): RelayCall[] {
  const calls: RelayCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const method = init.method ?? 'GET';
      const path = input.slice(ENDPOINT.length + 1);
      const headers: Record<string, string> = {};
      for (const [name, value] of Object.entries(init.headers ?? {})) {
        if (typeof value === 'string') headers[name.toLowerCase()] = value;
      }
      const call: RelayCall = {
        method,
        path,
        headers,
        body: typeof init.body === 'string' ? JSON.parse(init.body) : undefined,
      };
      calls.push(call);
      const route = routes[`${method} ${path}`];
      const answer = typeof route === 'function' ? route(call) : route;
      if (answer?.raw) return answer.raw;
      return new Response(JSON.stringify(answer?.body ?? { code: 'not_found' }), {
        status: answer ? (answer.status ?? 200) : 404,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
  return calls;
}

/** Routes for a connected Studio with the two features above. */
export function connectedRoutes(extra: RelayRoutes = {}): RelayRoutes {
  return {
    'GET capabilities': { body: BOOTSTRAP },
    'GET features': { body: { features: [EQUIPMENT, ISSUES] } },
    ...extra,
  };
}
