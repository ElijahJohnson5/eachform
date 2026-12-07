/**
 * The TypeScript driver of the host-SDK registration format
 * (`protocol/fixtures/host-sdk/schemas/registrations.schema.json`): turns one registrations
 * document into `@eachform/server` calls, in document order. Every other SDK writes the same small
 * driver against its own registration API.
 *
 * Behaviour the format describes declaratively (an `authorize` verdict, a resource's fixed
 * output) becomes a function here; nothing else is invented.
 */

import { authorized, createEachformServer, protocolSchema } from '@eachform/server';
import type {
  AccessClassOptions,
  ActionHandle,
  CatalogOptions,
  EachformServer,
  EachformServerOptions,
  SchemaSource,
} from '@eachform/server';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

/** `allow` (exactly `true`), `deny` (`false`) or `throw`. */
export type Verdict = 'allow' | 'deny' | 'throw';

/** An action's `authorize`: a verdict, or `never` (it never answers: the deadline decides). */
export type ActionVerdict = Verdict | 'never';

/** An access class's rule: a verdict, or allow only a null anchor and these anchors. */
export type AccessVerdict = Verdict | { readonly anchors: readonly string[] };

/** A slot's records rule: a verdict, or allow only these accesses. */
export type RecordsVerdict = Verdict | { readonly accesses: readonly ('read' | 'write')[] };

interface Described {
  readonly name: string;
  readonly version: string;
  readonly description: string;
  readonly catalog?: CatalogOptions;
}

interface AccessClassSpec {
  readonly description: string;
  readonly anchor: { readonly entity: string; readonly context?: string };
  readonly operations: AccessClassOptions['operations'];
  readonly roles?: NonNullable<AccessClassOptions['roles']>;
  readonly writable?: NonNullable<AccessClassOptions['writable']>;
  readonly authorize?: AccessVerdict;
}

interface RecordsSpec {
  readonly authorize?: RecordsVerdict;
  readonly collections?: Readonly<Record<string, readonly string[]>>;
}

export type Registration =
  | (Described & {
      readonly kind: 'resource';
      readonly input: JsonObject;
      readonly output: JsonObject;
      readonly permissions?: readonly string[];
      readonly authorize?: Verdict;
      /** What `resolve` returns (`null`: not found). Default `{}`. */
      readonly resolve?: Json;
    })
  | (Described & {
      readonly kind: 'action';
      readonly input: JsonObject;
      readonly output: JsonObject;
      readonly permissions?: readonly string[];
      readonly timeoutMs?: number;
      readonly authorize?: ActionVerdict;
      /** What `run` returns. Default `{}`. */
      readonly run?: Json;
      /** `return` (default) `run`'s value, `throw`, or `never` answer. */
      readonly runs?: 'return' | 'throw' | 'never';
    })
  | (Described & {
      readonly kind: 'hook';
      readonly input: JsonObject;
      readonly deadlineMs: number;
      readonly errorCodes?: { readonly denied?: string; readonly unavailable?: string };
    })
  | (Described & {
      readonly kind: 'slot';
      readonly context: JsonObject;
      readonly permissions?: readonly string[];
      readonly resources?: readonly string[];
      readonly actions?: readonly string[];
      readonly records?: RecordsSpec;
      readonly accessClasses?: Readonly<Record<string, AccessClassSpec>>;
    })
  | (Described & {
      readonly kind: 'pageSurface';
      readonly context: JsonObject;
      readonly permissions?: readonly string[];
      readonly resources?: readonly string[];
      readonly actions?: readonly string[];
      readonly records?: RecordsSpec;
      readonly recordContext?: string;
      readonly accessClasses?: Readonly<Record<string, AccessClassSpec>>;
      readonly navigation?: { readonly placement: string; readonly description: string };
      readonly authorize?: Verdict;
    })
  | (Described & {
      readonly kind: 'block';
      readonly label: string;
      readonly props: JsonObject;
    })
  | (Described & {
      readonly kind: 'region';
      readonly label: string;
      readonly context: JsonObject;
      readonly blocks: readonly string[];
      readonly permissions?: readonly string[];
      readonly resources?: readonly string[];
      readonly modes?: readonly 'replace'[];
      readonly accessClasses?: Readonly<Record<string, AccessClassSpec>>;
      readonly timeoutMs?: number;
    })
  | (Described & {
      readonly kind: 'navigation';
      readonly label: string;
      readonly entries: readonly {
        readonly id: string;
        readonly label: string;
        readonly href: string;
        readonly reserved?: boolean;
        readonly roles?: readonly string[];
      }[];
      /** `href` with `{slug}` standing for the page's slug. */
      readonly pages?: { readonly surface: string; readonly href: string };
      readonly timeoutMs?: number;
    });

/** One registrations document. */
export interface Registrations {
  readonly description?: string;
  readonly appId: string;
  readonly environment: string;
  readonly permissions?: Readonly<Record<string, { readonly description: string }>>;
  readonly roles?: Readonly<Record<string, { readonly description: string }>>;
  /** Host components that are not blocks (`createEachformServer({ components })`). */
  readonly components?: Readonly<
    Record<
      string,
      {
        readonly version: string;
        readonly description: string;
        readonly label?: string;
        readonly props: JsonObject;
        readonly catalog?: CatalogOptions;
      }
    >
  >;
  readonly register: readonly Registration[];
}

/** A schema position: JSON Schema as it is, or `{"$protocolSchema": "<document>"}`. */
function schema(value: JsonObject): SchemaSource {
  const name = value['$protocolSchema'];
  if (typeof name !== 'string') return value;
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the case names a document; the SDK refuses unknown ones
  return protocolSchema(name as Parameters<typeof protocolSchema>[0]);
}

/**
 * What the runner needs from a server beyond the SDK's API: each action's handle (`invoke`), and
 * how many host callbacks are stalled (an `authorize: never` or `runs: never` that started), so
 * it can advance the SDK's deadline clock once one is.
 */
export interface DriverState {
  readonly actions: Map<string, ActionHandle<unknown, unknown, unknown>>;
  stalled: number;
}

const DRIVER = new WeakMap<EachformServer, DriverState>();

/** The driver state of a server {@link serverFor} built. */
export function driverState(server: EachformServer): DriverState {
  const state = DRIVER.get(server);
  if (!state) throw new TypeError('not a server the driver built');
  return state;
}

/** A promise that never settles, after telling the runner a callback stalled. */
function stall(state: DriverState): Promise<never> {
  state.stalled += 1;
  return new Promise<never>(() => undefined);
}

/** The function a verdict stands for. */
function verdict(value: Verdict | undefined): () => boolean {
  return () => {
    if (value === 'throw') throw new Error('conformance: authorize throws');
    return value !== 'deny';
  };
}

/** The function an access class's rule stands for. */
function accessVerdict(
  value: AccessVerdict | undefined,
): (args: { readonly anchor: string | null }) => boolean {
  if (typeof value === 'object') {
    return ({ anchor }) => anchor === null || value.anchors.includes(anchor);
  }
  return verdict(value);
}

function accessClasses(
  specs: Readonly<Record<string, AccessClassSpec>> | undefined,
): Record<string, AccessClassOptions> | undefined {
  if (specs === undefined) return undefined;
  return Object.fromEntries(
    Object.entries(specs).map(([name, spec]) => {
      const { authorize, ...rest } = spec;
      return [name, { ...rest, authorize: accessVerdict(authorize) }];
    }),
  );
}

function records(spec: RecordsSpec | undefined) {
  if (spec === undefined) return undefined;
  const { authorize, ...rest } = spec;
  const rule = authorize;
  return {
    ...rest,
    authorize:
      typeof rule === 'object'
        ? ({ access }: { readonly access: 'read' | 'write' }) => rule.accesses.includes(access)
        : verdict(rule),
  };
}

/** `T` with members that may be `undefined` made optional and not `undefined`. */
type Defined<T> = {
  [K in keyof T as undefined extends T[K] ? never : K]: T[K];
} & {
  [K in keyof T as undefined extends T[K] ? K : never]?: Exclude<T[K], undefined>;
};

/** Drops `undefined` members (`exactOptionalPropertyTypes`). */
function defined<T extends object>(value: T): Defined<T> {
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- same members minus undefined ones
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Defined<T>;
}

/** Applies one registration to `server`. */
export function register(server: EachformServer, entry: Registration, state: DriverState): void {
  const common = defined({
    version: entry.version,
    description: entry.description,
    catalog: entry.catalog,
  });
  switch (entry.kind) {
    case 'resource': {
      const output = entry.resolve === undefined ? {} : entry.resolve;
      server.resource(
        entry.name,
        defined({
          ...common,
          input: schema(entry.input),
          output: schema(entry.output),
          permissions: entry.permissions,
          authorize: () => verdict(entry.authorize)() && authorized(output),
          resolve: ({ authorized: value }: { authorized: Json }) => value,
        }),
      );
      return;
    }
    case 'action': {
      const decide = entry.authorize;
      const handle = server.action(
        entry.name,
        defined({
          ...common,
          input: schema(entry.input),
          output: schema(entry.output),
          permissions: entry.permissions,
          timeoutMs: entry.timeoutMs,
          authorize: async () => (decide === 'never' ? stall(state) : verdict(decide)()),
          run: async () => {
            if (entry.runs === 'never') return stall(state);
            if (entry.runs === 'throw') throw new Error('conformance: run throws');
            return entry.run === undefined ? {} : entry.run;
          },
        }),
      );
      state.actions.set(entry.name, handle);
      return;
    }
    case 'hook':
      server.hook(
        entry.name,
        defined({
          ...common,
          input: schema(entry.input),
          mode: 'guard' as const,
          failurePolicy: 'deny' as const,
          deadlineMs: entry.deadlineMs,
          errorCodes: entry.errorCodes,
        }),
      );
      return;
    case 'slot':
      server.slot(
        entry.name,
        defined({
          ...common,
          context: schema(entry.context),
          permissions: entry.permissions,
          resources: entry.resources,
          actions: entry.actions,
          records: records(entry.records),
          accessClasses: accessClasses(entry.accessClasses),
        }),
      );
      return;
    case 'pageSurface':
      server.pageSurface(
        entry.name,
        defined({
          ...common,
          context: schema(entry.context),
          permissions: entry.permissions,
          resources: entry.resources,
          actions: entry.actions,
          records: records(entry.records),
          recordContext: entry.recordContext,
          accessClasses: accessClasses(entry.accessClasses),
          navigation: entry.navigation,
          authorize: verdict(entry.authorize),
        }),
      );
      return;
    case 'block':
      server.block(entry.name, { ...common, label: entry.label, props: schema(entry.props) });
      return;
    case 'region':
      server.region(
        entry.name,
        defined({
          ...common,
          label: entry.label,
          context: schema(entry.context),
          blocks: entry.blocks,
          permissions: entry.permissions,
          resources: entry.resources,
          modes: entry.modes,
          accessClasses: accessClasses(entry.accessClasses),
          timeoutMs: entry.timeoutMs,
        }),
      );
      return;
    case 'navigation': {
      const pages = entry.pages;
      server.navigation(
        entry.name,
        defined({
          ...common,
          label: entry.label,
          entries: entry.entries,
          pages:
            pages === undefined
              ? undefined
              : {
                  surface: pages.surface,
                  href: (slug: string) => pages.href.replaceAll('{slug}', slug),
                },
          timeoutMs: entry.timeoutMs,
        }),
      );
      return;
    }
    default:
      throw new TypeError(`unknown registration kind ${JSON.stringify(entry)}`);
  }
}

/** Server options the registrations do not decide (runtime, session, routes), from the runner. */
export type RunnerOptions = Omit<
  EachformServerOptions,
  'appId' | 'environment' | 'permissions' | 'roles'
>;

/**
 * A server built from `registrations`: the server options they carry plus `options`, then each
 * registration in order.
 *
 * @throws whatever the SDK throws for a registration it refuses
 */
export function serverFor(registrations: Registrations, options: RunnerOptions): EachformServer {
  const server = createEachformServer(
    defined({
      ...options,
      appId: registrations.appId,
      environment: registrations.environment,
      permissions: registrations.permissions,
      roles: registrations.roles,
      components:
        registrations.components === undefined
          ? undefined
          : Object.fromEntries(
              Object.entries(registrations.components).map(([name, component]) => [
                name,
                { ...component, props: schema(component.props) },
              ]),
            ),
    }),
  );
  const state: DriverState = { actions: new Map(), stalled: 0 };
  DRIVER.set(server, state);
  for (const entry of registrations.register) register(server, entry, state);
  return server;
}
