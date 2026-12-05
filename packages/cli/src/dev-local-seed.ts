/**
 * Seeding the local control plane for `eachform dev --local` (ADR-0034), so `link`, `dev` and
 * `doctor` work without a click. DEVELOPMENT ONLY, and it says so wherever it prints:
 *
 * 1. `management eachform:seed-dev` (the command `mise run management:seed` runs; it refuses to
 *    run with APP_ENV=production) creates organization `acme`, the users
 *    `{owner,engineer,publisher,viewer}@acme.test` with the password `password`, and the
 *    platform build-worker token. Its other output (the `fieldservice` sample app and its tokens)
 *    is not used.
 * 2. The CLI then signs in to the Console as `owner@acme.test` over HTTP and does what the owner
 *    would click: create the app and environment named in `eachform.json`, map the dev tenant and
 *    opt it in to Studio, issue a runtime credential, a Studio broker and a CLI token (all five
 *    user scopes, owner role). Only existing Console routes are used, with their validation,
 *    authorization and audit; no database is written behind the app's back.
 *
 * The tokens go to 0600 files in `.eachform/stack/`. A Console sign-in sends `Sec-Fetch-Site:
 * same-origin` like the browser would, which is how laravel-rust's `PreventRequestForgery` lets
 * a non-browser client through; the Console is only published on 127.0.0.1.
 */

import { CliError, printable } from './errors.ts';

export const LOCAL_ORG = 'acme';
export const LOCAL_OWNER = 'owner@acme.test';
/** The seeded users' password: a fixed, public dev value (never for anything but the local stack). */
export const LOCAL_PASSWORD = 'password';
const USER_SCOPES = [
  'contracts:write',
  'drafts:write',
  'builds:write',
  'releases:approve',
  'installations:write',
];

/** The fetch the seed uses (global fetch; tests fake it). */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** The `seed-dev` output line that carries the build-worker token. */
export function buildWorkerToken(seedOutput: string): string {
  const line = seedOutput.split('\n').find((l) => l.startsWith('EACHFORM_BUILD_WORKER_TOKEN='));
  const token = line?.slice('EACHFORM_BUILD_WORKER_TOKEN='.length).trim() ?? '';
  if (!/^[A-Za-z0-9_.~+/=-]{16,512}$/u.test(token)) {
    throw new CliError('eachform:seed-dev printed no build-worker token', { code: 'EF0406' });
  }
  return token;
}

interface InertiaPage {
  readonly component?: string;
  readonly props?: Record<string, unknown>;
}

interface Answer {
  readonly status: number;
  readonly location: string | undefined;
  readonly page: InertiaPage | undefined;
}

function pageOf(body: unknown): InertiaPage {
  if (typeof body !== 'object' || body === null) return {};
  const component: unknown = Reflect.get(body, 'component');
  const props: unknown = Reflect.get(body, 'props');
  return {
    ...(typeof component === 'string' ? { component } : {}),
    ...(typeof props === 'object' && props !== null
      ? { props: Object.fromEntries(Object.entries(props)) }
      : {}),
  };
}

function cookiesOf(response: Response): [string, string][] {
  return response.headers.getSetCookie().flatMap((header) => {
    const pair = header.split(';')[0] ?? '';
    const at = pair.indexOf('=');
    return at > 0
      ? [[pair.slice(0, at).trim(), pair.slice(at + 1).trim()] as [string, string]]
      : [];
  });
}

/** A signed-in Console session (cookie jar, Inertia JSON requests). */
export class ConsoleSession {
  private readonly cookies = new Map<string, string>();
  private version = '';
  private readonly fetchFn: Fetch;
  readonly baseUrl: string;

  constructor(fetchFn: Fetch, baseUrl: string) {
    this.fetchFn = fetchFn;
    this.baseUrl = baseUrl;
  }

  private headers(json: boolean): Record<string, string> {
    const xsrf = this.cookies.get('XSRF-TOKEN');
    return {
      accept: 'text/html, application/xhtml+xml',
      'x-inertia': 'true',
      'x-inertia-version': this.version,
      'x-requested-with': 'XMLHttpRequest',
      // What a same-origin browser page sends (the CSRF middleware's first check).
      'sec-fetch-site': 'same-origin',
      origin: this.baseUrl,
      ...(xsrf === undefined ? {} : { 'x-xsrf-token': decodeURIComponent(xsrf) }),
      ...(json ? { 'content-type': 'application/json' } : {}),
      cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    };
  }

  private async send(method: string, path: string, body?: unknown): Promise<Answer> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: this.headers(body !== undefined),
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (error) {
      throw new CliError(
        `cannot reach the local Console at ${this.baseUrl} (${error instanceof Error ? error.message : String(error)})`,
        { code: 'EF0406' },
      );
    }
    for (const [name, value] of cookiesOf(response)) this.cookies.set(name, value);
    const location =
      response.headers.get('x-inertia-location') ?? response.headers.get('location') ?? undefined;
    let page: InertiaPage | undefined;
    if (response.headers.get('x-inertia') === 'true') {
      page = pageOf(await response.json());
    } else {
      await response.body?.cancel();
    }
    return { status: response.status, location, page };
  }

  /** A request whose redirects are followed (as GETs) to the page they end on. */
  async request(method: string, path: string, body?: unknown): Promise<Answer> {
    let answer = await this.send(method, path, body);
    for (let hops = 0; hops < 5 && answer.status >= 300 && answer.status < 400; hops += 1) {
      if (answer.location === undefined) break;
      const next = new URL(answer.location, this.baseUrl);
      // oxlint-disable-next-line no-await-in-loop -- redirects are sequential
      answer = await this.send('GET', `${next.pathname}${next.search}`);
    }
    if (answer.status === 409 && answer.location !== undefined) {
      // A new asset version: Inertia answers 409 once; the next request carries the version.
      answer = await this.send(method, path, body);
    }
    return answer;
  }

  /** The asset version from the first, plain page load (Inertia sends it in the page JSON). */
  private async bootstrap(): Promise<void> {
    let response: Response;
    try {
      response = await this.fetchFn(`${this.baseUrl}/login`, {
        method: 'GET',
        headers: { accept: 'text/html' },
        redirect: 'manual',
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new CliError(
        `cannot reach the local Console at ${this.baseUrl} (${error instanceof Error ? error.message : String(error)})`,
        { code: 'EF0406' },
      );
    }
    for (const [name, value] of cookiesOf(response)) this.cookies.set(name, value);
    const html = await response.text();
    const version = /"version":"([^"]*)"/u.exec(html)?.[1];
    if (version !== undefined) this.version = version;
  }

  /** Signs in (`POST /login`). */
  async login(email: string, password: string): Promise<void> {
    await this.bootstrap();
    const answer = await this.request('POST', '/login', { email, password });
    if (answer.page?.component === 'auth/Login' || answer.status >= 400) {
      throw new CliError(`the local Console refused the sign-in of ${email}`, { code: 'EF0406' });
    }
  }
}

function errorsOf(answer: Answer): string {
  const errors = answer.page?.props?.['errors'];
  if (typeof errors !== 'object' || errors === null) return '';
  return Object.entries(errors)
    .map(([field, message]) => `${field}: ${String(message)}`)
    .join('; ');
}

function fail(what: string, answer: Answer): never {
  const errors = errorsOf(answer);
  throw new CliError(
    `${what} failed in the local Console (HTTP ${answer.status}${errors === '' ? '' : `, ${printable(errors, 300)}`})`,
    { code: 'EF0406' },
  );
}

function issuedToken(answer: Answer, what: string): string {
  const issued = answer.page?.props?.['issued'];
  const token =
    typeof issued === 'object' && issued !== null ? Reflect.get(issued, 'token') : undefined;
  if (typeof token !== 'string' || token === '') fail(what, answer);
  return token;
}

/** What the CLI needs from the seeded control plane. */
export interface LocalSeed {
  readonly environmentId: string;
}

export interface SeedTarget {
  readonly app: string;
  readonly environment: string;
  readonly tenant: string | undefined;
}

const segment = encodeURIComponent;

/** Creates the app, environment and dev tenant when missing; returns the environment id. */
export async function ensureTarget(
  session: ConsoleSession,
  target: SeedTarget,
): Promise<LocalSeed> {
  const app = `/orgs/${LOCAL_ORG}/apps/${segment(target.app)}`;
  const env = `${app}/environments/${segment(target.environment)}`;
  if ((await session.request('GET', app)).status !== 200) {
    const created = await session.request('POST', `/orgs/${LOCAL_ORG}/applications`, {
      name: target.app,
      slug: target.app,
    });
    if (created.page?.component !== 'applications/Show')
      fail(`creating app ${target.app}`, created);
  }
  if ((await session.request('GET', env)).status !== 200) {
    const created = await session.request('POST', `${app}/environments`, {
      name: target.environment,
      is_test: true,
    });
    if (created.page?.component !== 'environments/Show') {
      fail(`creating environment ${target.environment}`, created);
    }
  }
  if (target.tenant !== undefined) {
    const shown = await session.request('GET', env);
    const tenants = shown.page?.props?.['tenants'];
    const mapped =
      Array.isArray(tenants) &&
      tenants.some(
        (tenant) =>
          typeof tenant === 'object' &&
          tenant !== null &&
          Reflect.get(tenant, 'external_id') === target.tenant,
      );
    if (!mapped) {
      const answer = await session.request('POST', `${env}/tenants`, {
        external_id: target.tenant,
        name: target.tenant,
      });
      if (errorsOf(answer) !== '') fail(`mapping tenant ${target.tenant}`, answer);
    }
    const eligible = await session.request('PUT', `${env}/tenants/studio-eligibility`, {
      external_id: target.tenant,
      enabled: true,
    });
    if (errorsOf(eligible) !== '') fail(`opting tenant ${target.tenant} in to Studio`, eligible);
  }
  const guide = await session.request('GET', `${env}/guide`);
  const id = guide.page?.props?.['environmentId'];
  if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/u.test(id))
    fail('reading the environment id', guide);
  return { environmentId: id };
}

/** A runtime credential (`broker: false`) or Studio broker for the environment, shown once. */
export async function issueEnvironmentCredential(
  session: ConsoleSession,
  target: SeedTarget,
  broker: boolean,
): Promise<string> {
  const path = `/orgs/${LOCAL_ORG}/apps/${segment(target.app)}/environments/${segment(target.environment)}/credentials`;
  const what = broker ? 'issuing the Studio broker' : 'issuing the runtime credential';
  const answer = await session.request('POST', path, {
    name: broker ? 'eachform dev --local studio' : 'eachform dev --local runtime',
    studio_broker: broker,
  });
  return issuedToken(answer, what);
}

/** A CLI token for the owner, with every user scope, for a year. */
export async function issueCliToken(session: ConsoleSession): Promise<string> {
  const answer = await session.request('POST', `/orgs/${LOCAL_ORG}/tokens`, {
    name: 'eachform dev --local',
    scopes: USER_SCOPES,
    days: 365,
  });
  return issuedToken(answer, 'issuing the CLI token');
}
