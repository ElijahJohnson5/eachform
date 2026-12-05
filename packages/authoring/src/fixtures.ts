/**
 * Synthetic preview fixtures (`fixtures: 1`, ADR-0020) as the authoring engine uses them: the
 * provider's sample page context, resource outputs, feature records and sample users of one
 * feature. They are the only data a draft preview renders and the only data an authoring model
 * sees besides the catalog and the plans. Checked for shape and bounds here; the provider keeps
 * them free of customer data (the control plane checks them the same way when it offers a build).
 */

const SLUG = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const ROLE = /^[a-z][a-z0-9_.:-]*$/;
const MAX_FIXTURE_BYTES = 256 * 1024;

export interface PreviewFixtureRecord {
  readonly id: string;
  readonly version: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly updatedBy: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface PreviewFixtureSample {
  readonly id: string;
  readonly label: string;
  readonly roles: readonly string[];
  readonly otherOrganization?: boolean;
}

export interface PreviewFixtures {
  readonly fixtures: 1;
  readonly feature: string;
  readonly description: string;
  readonly pageContext: Readonly<Record<string, unknown>>;
  readonly resources: Readonly<Record<string, unknown>>;
  readonly records: Readonly<Record<string, readonly PreviewFixtureRecord[]>>;
  readonly samples: readonly PreviewFixtureSample[];
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFixtureRecord(value: unknown): value is PreviewFixtureRecord {
  if (!isRecord(value)) return false;
  const { id, version, createdAt, updatedAt, updatedBy, body } = value;
  return (
    typeof id === 'string' &&
    id.length > 0 &&
    id.length <= 64 &&
    typeof version === 'number' &&
    Number.isSafeInteger(version) &&
    version >= 1 &&
    typeof createdAt === 'string' &&
    typeof updatedAt === 'string' &&
    typeof updatedBy === 'string' &&
    isRecord(body)
  );
}

function isSample(value: unknown): value is PreviewFixtureSample {
  if (!isRecord(value)) return false;
  const { id, label, roles, otherOrganization } = value;
  return (
    typeof id === 'string' &&
    SLUG.test(id) &&
    typeof label === 'string' &&
    label.length > 0 &&
    label.length <= 120 &&
    Array.isArray(roles) &&
    roles.length >= 1 &&
    roles.every((role) => typeof role === 'string' && ROLE.test(role)) &&
    (otherOrganization === undefined || typeof otherOrganization === 'boolean')
  );
}

function fail(what: string): never {
  throw new TypeError(`preview fixtures: ${what}`);
}

/**
 * The fixtures document, checked.
 *
 * @throws {TypeError} when it is not a `fixtures: 1` document of the expected shape and size
 */
export function parsePreviewFixtures(value: unknown): PreviewFixtures {
  if (!isRecord(value)) return fail('not an object');
  if (new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_FIXTURE_BYTES) {
    fail(`larger than ${MAX_FIXTURE_BYTES} bytes`);
  }
  const { fixtures, feature, description, pageContext, resources, records, samples } = value;
  if (fixtures !== 1) fail('fixtures must be 1');
  if (typeof feature !== 'string' || !SLUG.test(feature)) fail('feature must be a feature slug');
  if (typeof description !== 'string') fail('description must be a string');
  if (!isRecord(pageContext) || !isRecord(resources) || !isRecord(records)) {
    fail('pageContext, resources and records must be objects');
  }
  for (const list of Object.values(isRecord(records) ? records : {})) {
    if (!Array.isArray(list) || list.length > 50 || !list.every(isFixtureRecord)) {
      fail('records must be lists of at most 50 feature records');
    }
  }
  if (!Array.isArray(samples) || samples.length < 1 || samples.length > 8) {
    fail('samples must hold 1 to 8 sample users');
  }
  if (Array.isArray(samples) && !samples.every(isSample)) {
    fail('every sample needs an id, a label and roles');
  }
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- checked member by member above
  return structuredClone(value) as unknown as PreviewFixtures;
}
