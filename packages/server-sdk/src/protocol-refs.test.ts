// F3: hosts register the protocol's reference schemas as they are; the SDK bundles their
// protocol references into a self-contained, deterministic schema that validates exactly like
// the protocol's own validator.
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import { ProtocolError, canonicalize, validateSchema } from '@adaptive/protocol';
import type { DocumentName } from '@adaptive/protocol';
import { describe, expect, it } from 'vitest';

import { protocolSchema } from './protocol-refs.ts';
import { SchemaError, compileSchema } from './schema.ts';
import { createAdaptiveServer } from './server.ts';
import { captureLogger } from './testing.ts';

const FIXTURES = fileURLToPath(new URL('../../../protocol/fixtures/', import.meta.url));
const COMMON = 'https://adaptive.invalid/protocol/v1/common.schema.json';

interface Expectations {
  readonly invalid: Readonly<Record<string, { readonly stage: string }>>;
}

/** Fixtures of `document` that are about the schema stage (valid ones, or rejected by schema). */
async function schemaFixtures(document: DocumentName): Promise<[string, unknown, boolean][]> {
  const expectations: Expectations = JSON.parse(
    await readFile(`${FIXTURES}expectations.json`, 'utf8'),
  );
  const out: [string, unknown, boolean][] = [];
  for (const kind of ['valid', 'invalid'] as const) {
    const dir = `${FIXTURES}${kind}/${document}/`;
    // oxlint-disable-next-line no-await-in-loop -- two directories
    const names = await readdir(dir);
    for (const name of names) {
      if (
        kind === 'invalid' &&
        expectations.invalid[`invalid/${document}/${name}`]?.stage !== 'schema'
      ) {
        continue;
      }
      // oxlint-disable-next-line no-await-in-loop -- a few dozen small files
      const text = await readFile(`${dir}${name}`, 'utf8');
      out.push([`${kind}/${name}`, JSON.parse(text), kind === 'valid']);
    }
  }
  return out;
}

function bundledUiTree(): string {
  return canonicalize(compileSchema(protocolSchema('ui-tree'), 'output', 'tree').json);
}

function protocolAccepts(document: DocumentName, value: unknown): boolean {
  try {
    validateSchema(document, value);
    return true;
  } catch (error) {
    if (error instanceof ProtocolError) return false;
    throw error;
  }
}

describe('protocol schemas as host schemas', () => {
  it.each(['job.beforeComplete@1.0.0.input', 'ui-tree', 'slot-response'] as const)(
    '%s: accepts and rejects every schema fixture exactly like the protocol validator',
    async (document) => {
      const compiled = compileSchema(protocolSchema(document), 'input', 'test');
      const fixtures = await schemaFixtures(document);
      expect(fixtures.length).toBeGreaterThan(2);
      for (const [name, value, valid] of fixtures) {
        expect({ name, accepted: compiled.check(value) === undefined }).toEqual({
          name,
          accepted: protocolAccepts(document, value),
        });
        expect({ name, accepted: protocolAccepts(document, value) }).toEqual({
          name,
          accepted: valid,
        });
      }
    },
  );

  it('is self-contained: no $id, every reference local, protocol definitions copied unchanged', () => {
    const { json } = compileSchema(
      protocolSchema('job.beforeComplete@1.0.0.input'),
      'output',
      'hook',
    );
    expect(json['$id']).toBeUndefined();
    const refs = [...JSON.stringify(json).matchAll(/"\$ref":"([^"]*)"/g)].map((m) => m[1]);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) expect(ref).toMatch(/^#\/\$defs\//);
    expect(json['$defs']).toMatchObject({
      opaqueId: {
        type: 'string',
        maxLength: 128,
        pattern: '^[A-Za-z0-9][A-Za-z0-9._:@|/+=-]*$',
      },
      safeUint: { type: 'integer', minimum: 0, maximum: 9007199254740991 },
    });
  });

  it('is deterministic', () => {
    expect(bundledUiTree()).toBe(bundledUiTree());
  });

  it('bundles protocol definitions a host schema references by absolute URI', () => {
    const compiled = compileSchema(
      {
        type: 'object',
        required: ['jobId'],
        properties: { jobId: { $ref: `${COMMON}#/$defs/opaqueId` } },
        $defs: { unused: { type: 'string' } },
      },
      'input',
      'host',
    );
    expect(compiled.json['properties']).toEqual({ jobId: { $ref: '#/$defs/opaqueId' } });
    expect(compiled.check({ jobId: 'job_1' })).toBeUndefined();
    expect(compiled.check({ jobId: ' starts with a space' })).toBeDefined();
  });

  it.each([
    ['a remote host', { $ref: 'https://evil.example/schema.json' }],
    ['a relative path without a protocol base', { $ref: 'common.schema.json#/$defs/opaqueId' }],
    ['an unknown protocol definition', { $ref: `${COMMON}#/$defs/nope` }],
    ['a pointer that is not #/$defs/<name>', { $ref: `${COMMON}#/properties/x` }],
    ['a query string', { $ref: `${COMMON}?x=1#/$defs/opaqueId` }],
    [
      'a collision with the schema’s own $defs',
      { $defs: { opaqueId: { type: 'number' } }, $ref: `${COMMON}#/$defs/opaqueId` },
    ],
    ['a remote $dynamicRef', { $dynamicRef: `${COMMON}#meta` }],
  ])('refuses %s', (_label, schema) => {
    expect(() => compileSchema(schema, 'input', 'host')).toThrow(SchemaError);
  });

  it('registers as a hook input, and the contract embeds the bundled copy', () => {
    const adaptive = createAdaptiveServer({
      appId: 'app_1',
      environment: 'development',
      logger: captureLogger().logger,
    });
    adaptive.hook('job.beforeComplete', {
      version: '1.0.0',
      description: 'Reference snapshot.',
      input: protocolSchema('job.beforeComplete@1.0.0.input'),
      mode: 'guard',
      failurePolicy: 'deny',
      deadlineMs: 100,
    });
    const { bundle } = adaptive.exportContract();
    const embedded = JSON.stringify(bundle.schemas);
    expect(embedded).not.toContain('common.schema.json');
    expect(embedded).not.toContain('adaptive.invalid');
  });
});
