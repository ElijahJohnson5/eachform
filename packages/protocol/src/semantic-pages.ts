// Page hierarchy and writable anchors (ADR-0039): the semantic checks of manifest parents, a
// resolved page's trail, a form's after-save message and an access class's `writable`. Mirrors
// `crates/protocol/src/semantic/{documents,panels,tree}.rs`.

import { isObject } from './semantic-json.ts';
import type { JsonObject } from './semantic-json.ts';

/** Most pages in one chain of parents: a top page and two below it. */
export const MAX_PAGE_DEPTH = 3;

const FIELD_NAME = /^[a-z][A-Za-z0-9]*$/;

/**
 * The fields a form's after-save message names: each `{name}` whose name is a field name
 * (`[a-z][A-Za-z0-9]*`), in order; any other brace is text.
 */
export function messageFields(message: string): string[] {
  const out: string[] = [];
  let rest = message;
  for (;;) {
    const open = rest.indexOf('{');
    if (open === -1) break;
    const after = rest.slice(open + 1);
    const close = after.indexOf('}');
    if (close === -1) break;
    const name = after.slice(0, close);
    if (FIELD_NAME.test(name)) {
      out.push(name);
      rest = after.slice(close + 1);
    } else {
      rest = after;
    }
  }
  return out;
}

const text = (value: unknown, key: string): string => {
  const member = isObject(value) ? value[key] : undefined;
  return typeof member === 'string' ? member : '';
};

/**
 * Page parents: another page of the manifest on the same surface, never for a page in the
 * navigation, ending at a top page within {@link MAX_PAGE_DEPTH} pages.
 */
export function checkPageParents(pages: JsonObject): void {
  const parentOf = (id: string): string | undefined => {
    const page = pages[id];
    const parent = isObject(page) ? page['parent'] : undefined;
    return typeof parent === 'string' ? parent : undefined;
  };
  for (const [id, page] of Object.entries(pages)) {
    const parent = parentOf(id);
    if (parent === undefined) continue;
    if (isObject(page) && Object.hasOwn(page, 'navigation')) {
      throw new Error(`pages.${id}: a page in the navigation is a top page and has no parent`);
    }
    const above = parent === id || !Object.hasOwn(pages, parent) ? undefined : pages[parent];
    if (above === undefined) {
      throw new Error(`pages.${id}.parent \`${parent}\` is not another page of this feature`);
    }
    if (text(above, 'surface') !== text(page, 'surface')) {
      throw new Error(`pages.${id}.parent \`${parent}\` is on another page surface`);
    }
    let depth = 1;
    let up: string | undefined = id;
    while (up !== undefined) {
      up = parentOf(up);
      if (up !== undefined) depth += 1;
      if (depth > MAX_PAGE_DEPTH) {
        throw new Error(
          `pages.${id}: its parents form a cycle or a chain of more than ${MAX_PAGE_DEPTH} pages`,
        );
      }
    }
  }
}

/**
 * A resolved page's place among its feature's pages: following `parents` up from the page gives
 * exactly `trail`, and the top of the trail has no parent.
 */
export function checkPageTrail(page: JsonObject): void {
  const parents = isObject(page['parents']) ? page['parents'] : {};
  const parentOf = (slug: string): string | undefined => {
    const parent = Object.hasOwn(parents, slug) ? parents[slug] : undefined;
    return typeof parent === 'string' ? parent : undefined;
  };
  const trail = Array.isArray(page['trail']) ? page['trail'] : [];
  let up = text(page, 'slug');
  for (const item of trail.toReversed()) {
    const expected = text(item, 'slug');
    if (parentOf(up) !== expected) {
      throw new Error(`page.trail does not follow page.parents above \`${up}\``);
    }
    up = expected;
  }
  const above = parentOf(up);
  if (above !== undefined) {
    throw new Error(`page.trail leaves out \`${above}\`, the parent of \`${up}\``);
  }
}

/** Writable anchors describe the writes their access class allows. */
export function checkWritableAnchors(surface: string, support: unknown): void {
  const classes = isObject(support) ? support['accessClasses'] : undefined;
  for (const [name, accessClass] of Object.entries(isObject(classes) ? classes : {})) {
    if (!isObject(accessClass) || !Object.hasOwn(accessClass, 'writable')) continue;
    const operations = Array.isArray(accessClass['operations']) ? accessClass['operations'] : [];
    if (!operations.some((operation) => operation === 'create' || operation === 'update')) {
      throw new Error(
        `storage.surfaces.${surface}.accessClasses.${name}.writable describes writes the class does not allow`,
      );
    }
  }
}
