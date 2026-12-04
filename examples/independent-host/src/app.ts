// The host app's own domain and authentication, standing in for an existing app's database and
// session store. Nothing here knows about Eachform.

export interface User {
  readonly id: string;
  readonly tenantId: string;
  readonly role: 'dispatcher' | 'guest';
}

export interface Job {
  readonly id: string;
  readonly tenantId: string;
  readonly kind: 'commercial' | 'standard';
  readonly valueCents: number;
  readonly status: string;
}

const users: ReadonlyMap<string, User> = new Map([
  ['alice', { id: 'alice', tenantId: 'tenant-a', role: 'dispatcher' }],
  ['bob', { id: 'bob', tenantId: 'tenant-b', role: 'dispatcher' }],
  ['carol', { id: 'carol', tenantId: 'tenant-a', role: 'guest' }],
]);

const jobs: ReadonlyMap<string, Job> = new Map([
  [
    'job-1',
    {
      id: 'job-1',
      tenantId: 'tenant-a',
      kind: 'commercial',
      valueCents: 650_000,
      status: 'scheduled',
    },
  ],
  [
    'job-2',
    { id: 'job-2', tenantId: 'tenant-b', kind: 'standard', valueCents: 12_000, status: 'open' },
  ],
]);

const sessions = new Map<string, User>();

/** Dev sign-in: a random session id for a known user. */
export function signIn(userId: string): string | undefined {
  const user = users.get(userId);
  if (user === undefined) return undefined;
  const sessionId = crypto.randomUUID();
  sessions.set(sessionId, user);
  return sessionId;
}

/** The signed-in user for a `Cookie` header, from the server-side session store. */
export function sessionUser(cookie: string | null | undefined): User | undefined {
  const sessionId = /(?:^|;\s*)sid=([^;]+)/.exec(cookie ?? '')?.[1];
  return sessionId === undefined ? undefined : sessions.get(sessionId);
}

/** The app's existing access rule: dispatchers read their own organization's jobs. */
export function findJobForUser(user: User, jobId: string): Job | undefined {
  const job = jobs.get(jobId);
  return job !== undefined && job.tenantId === user.tenantId && user.role === 'dispatcher'
    ? job
    : undefined;
}
