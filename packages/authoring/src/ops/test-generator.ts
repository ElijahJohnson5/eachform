// A seeded generator of random operation batches for the property-style tests: candidate
// operations built from a plan's own stable IDs, kept only when they apply.
import type { FeaturePlan, PlanView } from '@eachform/protocol';

import { allViews, entriesOf, isCollectionView, linksOf, recordFieldOf } from './access.ts';
import { applyOne, applySequence } from './sequence.ts';
import { equipment, issues } from './test-support.ts';
import type { PlanOp } from './types.ts';

/** Mulberry32: a small deterministic PRNG. */
export function prng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Random = () => number;
const pick = <T>(random: Random, items: readonly T[]): T | undefined =>
  items[Math.floor(random() * items.length)];
const shuffled = <T>(random: Random, items: readonly T[]): T[] =>
  items
    .map((item) => ({ item, key: random() }))
    .toSorted((a, b) => a.key - b.key)
    .map(({ item }) => item);

/** One candidate operation for `plan` (it may not apply; the caller keeps those that do). */
function candidate(random: Random, plan: FeaturePlan, n: number): PlanOp | undefined {
  const pages = Object.keys(plan.pages);
  const views = allViews(plan);
  const collections = Object.keys(plan.collections ?? {});
  const page = pick(random, pages) ?? '';
  const located = pick(random, views);
  const collection = pick(random, collections) ?? 'equipment';
  const definition = plan.collections?.[collection];
  const fields = Object.keys(definition?.record.properties ?? {});
  const field = pick(random, fields) ?? 'name';
  const enumFields = fields.filter((name) => {
    const schema = definition?.record.properties[name];
    return schema?.type === 'string' && schema.enum !== undefined;
  });
  const listViews = views.filter(
    ({ view }) =>
      isCollectionView(view) &&
      view.collection === collection &&
      (view.kind === 'list' || view.kind === 'create'),
  );
  const ref =
    located === undefined ? { page: '', view: '' } : { page: located.pageId, view: located.viewId };
  const actionViews = views.filter(({ view }) => isCollectionView(view) && view.kind === 'action');
  const action = pick(random, actionViews);
  const steps = action && isCollectionView(action.view) ? (action.view.steps ?? []) : [];
  switch (Math.floor(random() * 25)) {
    case 0:
      return { op: 'setPageTitle', page, title: `Title ${n}` };
    case 1:
      return {
        op: 'setAudience',
        page,
        roles: pick(random, [null, ['admin'], ['supervisor', 'admin']]) ?? null,
      };
    case 2:
      return {
        op: 'setNavigation',
        page,
        navigation: random() < 0.5 ? null : { label: `Nav ${n}`, order: n },
      };
    case 3: {
      const shown = (located === undefined ? [] : entriesOf(located.view))
        .map(recordFieldOf)
        .find((name) => name !== undefined);
      if (!located || !isCollectionView(located.view) || shown === undefined) return undefined;
      return {
        op: 'setFieldLabel',
        collection: located.view.collection,
        field: shown,
        label: `Label ${n}`,
        ...(random() < 0.5 ? { in: ref } : {}),
      };
    }
    case 4: {
      if (!located) return undefined;
      const entries = entriesOf(located.view);
      const kept = shuffled(random, entries).slice(0, 1 + Math.floor(random() * entries.length));
      return { op: 'setViewFields', ...ref, fields: kept };
    }
    case 5:
      return {
        op: 'addField',
        collection,
        field: `added${n}`,
        label: `Added ${n}`,
        schema:
          random() < 0.5 ? { type: 'string', maxLength: 20 } : { type: 'string', enum: ['a', 'b'] },
        required: random() < 0.3,
        ...(listViews.length > 0 && random() < 0.6
          ? { showIn: listViews.slice(0, 2).map((v) => ({ page: v.pageId, view: v.viewId })) }
          : {}),
      };
    case 6:
      return { op: 'removeField', collection, field };
    case 7:
      return { op: 'setFieldRequired', collection, field, required: random() < 0.5 };
    case 8: {
      const target = pick(random, enumFields);
      const schema = target === undefined ? undefined : definition?.record.properties[target];
      const values = schema?.type === 'string' ? (schema.enum ?? []) : [];
      const before = pick(random, [...values, undefined]);
      if (target === undefined) return undefined;
      return {
        op: 'addEnumValue',
        collection,
        field: target,
        value: `value${n}`,
        ...(random() < 0.5 ? { label: `Value ${n}` } : {}),
        ...(before === undefined ? {} : { before }),
      };
    }
    case 9: {
      const target = pick(random, enumFields);
      const schema = target === undefined ? undefined : definition?.record.properties[target];
      const value = schema?.type === 'string' ? pick(random, schema.enum ?? []) : undefined;
      return target === undefined || value === undefined
        ? undefined
        : { op: 'removeEnumValue', collection, field: target, value };
    }
    case 10:
      return {
        op: 'setIndexes',
        collection,
        indexes: shuffled(random, definition?.indexes ?? []).slice(0, 2),
      };
    case 11: {
      if (!located) return undefined;
      const view: PlanView = { ...structuredClone(located.view), id: `added${n}` };
      const before = pick(random, [
        ...views.filter((v) => v.pageId === page).map((v) => v.viewId),
        undefined,
      ]);
      return { op: 'addView', page, view, ...(before === undefined ? {} : { before }) };
    }
    case 12:
      return { op: 'removeView', ...ref };
    case 13: {
      const target = pick(random, pages);
      const before = pick(random, [
        ...(located === undefined ? [] : linksOf(located.view)).map((link) => link.page),
        undefined,
      ]);
      if (!target) return undefined;
      return {
        op: 'addLink',
        ...ref,
        link: { label: `Link ${n}`, page: target },
        ...(before === undefined ? {} : { before }),
      };
    }
    case 14: {
      const to = pick(
        random,
        (located === undefined ? [] : linksOf(located.view)).map((link) => link.page),
      );
      return to === undefined ? undefined : { op: 'removeLink', ...ref, to };
    }
    case 15:
      return { op: 'removePage', page };
    case 16: {
      const source = plan.pages[page];
      return source === undefined
        ? undefined
        : {
            op: 'addPage',
            page: `added-${n}`,
            definition: Object.assign(structuredClone(source), { slug: `added-${n}` }),
          };
    }
    case 17: {
      const list = pick(
        random,
        listViews.filter(({ view }) => view.kind === 'list'),
      );
      const index = pick(random, definition?.indexes ?? []);
      if (!list) return undefined;
      return {
        op: 'setViewFilter',
        page: list.pageId,
        view: list.viewId,
        where: index === undefined || random() < 0.3 ? null : { [index]: { const: `x${n}` } },
        ...(random() < 0.5 ? { limit: pick(random, [null, 10, 50]) ?? null } : {}),
      };
    }
    case 18:
      return {
        op: 'setFeatureInfo',
        ...(random() < 0.6 ? { description: random() < 0.3 ? null : `Description ${n}` } : {}),
        version: `1.${n}.0`,
      };
    case 19:
      return {
        op: 'setPermissions',
        permissions: shuffled(random, ['jobs.read', 'jobs.notes.write', 'inspections.write']).slice(
          0,
          2,
        ),
      };
    case 20:
      return definition === undefined
        ? undefined
        : { op: 'addCollection', collection: `added${n}`, definition: structuredClone(definition) };
    case 21:
      return { op: 'removeCollection', collection };
    case 22: {
      if (!action) return undefined;
      const before = pick(random, [...steps.map((step) => step.id), undefined]);
      return {
        op: 'addActionStep',
        page: action.pageId,
        view: action.viewId,
        step: {
          id: `added${n}`,
          action: 'jobs.addInternalNote',
          input: { jobId: { field: 'jobId' } },
        },
        ...(before === undefined ? {} : { before }),
      };
    }
    case 23: {
      const step = pick(random, steps);
      if (!action || !step) return undefined;
      return random() < 0.5
        ? { op: 'removeActionStep', page: action.pageId, view: action.viewId, step: step.id }
        : {
            op: 'bindStepInput',
            page: action.pageId,
            view: action.viewId,
            step: step.id,
            input: pick(random, ['jobId', 'text']) ?? 'text',
            binding: random() < 0.4 ? null : { const: `text ${n}` },
          };
    }
    default:
      return { op: 'replacePlan', plan: pick(random, [equipment, issues]) ?? equipment };
  }
}

/** A batch of up to `length` operations that apply to `start` one after another. */
export function batch(random: Random, start: FeaturePlan, length: number): PlanOp[] {
  const ops: PlanOp[] = [];
  let plan = applySequence(start, [], { published: null }).states[0] ?? start;
  for (let attempt = 0; ops.length < length && attempt < length * 20; attempt += 1) {
    const op = candidate(random, plan, attempt);
    if (op === undefined) continue;
    const next = applyOne(plan, op, { published: null });
    if ('failure' in next) continue;
    ops.push(op);
    plan = next.plan;
  }
  return ops;
}
