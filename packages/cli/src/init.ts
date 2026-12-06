/**
 * `eachform init`: sets an app up for Eachform. It detects the framework (Next.js App Router
 * first; anything else gets the Fetch-handler example) and the package manager, and plans the
 * project file, the server module (one function left to fill in) and the single route.
 *
 * A dry run by default: it lists the files and dependencies and writes nothing. `--apply` writes
 * them. It never replaces a file that exists and differs without a "yes" (terminal or `--yes`);
 * `eachform.json` is merged (settings already there are kept), `.gitignore` only gets a line
 * appended. Dependencies are listed with the install command, never installed.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';

import type { Invocation } from './cli-io.ts';
import { confirmedQuietly } from './confirm.ts';
import { addCommand, detectApp } from './detect.ts';
import type { AppShape } from './detect.ts';
import { CliError } from './errors.ts';
import { stringFlag } from './flags.ts';
import { fetchRoute, nextRoute, serverModule } from './init-templates.ts';
import { DEFAULTS, PROJECT_FILE, parseProject, projectText } from './project.ts';
import type { ProjectFile } from './project.ts';

export const INIT_PACKAGES = ['@eachform/server', '@eachform/react', 'server-only'] as const;
const GITIGNORE_LINE = '.eachform/';

/** One file of the plan. */
export interface PlannedFile {
  /** Relative to the app, with `/`. */
  readonly path: string;
  readonly content: string;
  readonly why: string;
  /** `create`; `same` (already so); `replace` (exists, differs); `merge` (eachform.json). */
  readonly action: 'create' | 'same' | 'replace' | 'merge' | 'append';
}

export interface InitPlan {
  readonly app: AppShape;
  readonly files: readonly PlannedFile[];
  /** Packages to add (not yet in package.json). */
  readonly packages: readonly string[];
  readonly install: string | undefined;
}

const posix = (path: string): string => path.split(sep).join('/');

/** An import specifier from `fromFile` to `toFile` (relative, without the `.ts` extension). */
export function importPath(fromFile: string, toFile: string): string {
  const path = posix(relative(dirname(fromFile), toFile)).replace(/\.ts$/u, '');
  return path.startsWith('.') ? path : `./${path}`;
}

function planned(root: string, path: string, content: string, why: string): PlannedFile {
  const absolute = join(root, path);
  if (!existsSync(absolute)) return { path, content, why, action: 'create' };
  const current = readFileSync(absolute, 'utf8');
  return { path, content, why, action: current === content ? 'same' : 'replace' };
}

/** What `init` would do in `root`. */
export function planInit(root: string, link: Partial<ProjectFile> = {}): InitPlan {
  const app = detectApp(root);
  const base = app.src || app.appDir === 'src/app' ? 'src/eachform' : 'eachform';
  const server = `${base}/server.ts`;
  const files: PlannedFile[] = [];

  const projectPath = join(root, PROJECT_FILE);
  const existing = existsSync(projectPath)
    ? parseProject(readFileSync(projectPath, 'utf8'), projectPath)
    : undefined;
  const wanted: ProjectFile = {
    ...link,
    ...(app.framework === 'next-app' ? { origin: 'http://localhost:3000' } : {}),
    server,
    exports: { contract: DEFAULTS.contract, catalog: DEFAULTS.catalog },
    // Settings already in the file win: init never changes what link or a person wrote.
    ...existing,
  };
  const text = projectText(wanted);
  files.push(
    existing === undefined
      ? {
          path: PROJECT_FILE,
          content: text,
          why: 'project file: app, environment, server module, exports',
          action: 'create',
        }
      : {
          path: PROJECT_FILE,
          content: text,
          why: 'project file: adds the missing settings, keeps yours',
          action: text === projectText(existing) ? 'same' : 'merge',
        },
  );

  // A server described by a command (a host in another language) gets no TS module or route.
  const serverFile = existing?.server ?? server;
  if (typeof serverFile === 'string') {
    if (existing?.server === undefined || !existsSync(join(root, serverFile))) {
      files.push(
        planned(root, serverFile, serverModule(), 'your server module: fill in resolveUser'),
      );
    }
    if (app.framework === 'next-app' && app.appDir !== undefined) {
      const route = `${app.appDir}/api/eachform/[...eachform]/route.ts`;
      files.push(
        planned(
          root,
          route,
          nextRoute(importPath(route, serverFile)),
          'one route for slots, pages, forms and Studio',
        ),
      );
    } else {
      const route = `${dirname(serverFile)}/route.ts`;
      files.push(
        planned(
          root,
          route,
          fetchRoute(importPath(route, serverFile)),
          'a Fetch handler to mount under /api/eachform/',
        ),
      );
    }
  }

  const gitignore = join(root, '.gitignore');
  const ignored =
    existsSync(gitignore) &&
    readFileSync(gitignore, 'utf8')
      .split('\n')
      .some((line) =>
        ['.eachform', '.eachform/', '/.eachform', '/.eachform/'].includes(line.trim()),
      );
  if (!ignored) {
    files.push({
      path: '.gitignore',
      content: `${GITIGNORE_LINE}\n`,
      why: `add ${GITIGNORE_LINE} (the local runtime key and settings)`,
      action: existsSync(gitignore) ? 'append' : 'create',
    });
  }

  const packages =
    typeof serverFile === 'string'
      ? INIT_PACKAGES.filter((name) => app.dependencies[name] === undefined)
      : [];
  return {
    app,
    files,
    packages,
    install: packages.length === 0 ? undefined : addCommand(app.packageManager, packages),
  };
}

const MARK = { create: '+', same: '=', replace: '!', merge: '~', append: '~' } as const;

function describeApp(app: AppShape): string {
  return app.framework === 'next-app'
    ? `Next.js App Router app (${app.packageManager}, routes in ${app.appDir ?? 'app'}/)`
    : `app without Next.js App Router (${app.packageManager}): Fetch-handler setup`;
}

function nextSteps(plan: InitPlan, serverFile: string): string[] {
  const steps = [
    ...(plan.install === undefined ? [] : [plan.install]),
    `Fill in resolveUser in ${serverFile}`,
    'npx eachform link      pick the app and environment (logs in if needed)',
    'npx eachform dev       local runtime, synced with your dev environment',
    'npx eachform doctor    checks every part of the wiring',
  ];
  return ['Next:', ...steps.map((step, index) => `  ${index + 1}. ${step}`)];
}

/** `eachform init [--apply] [--yes]`. */
export async function initCommand(invocation: Invocation): Promise<void> {
  const { io, values, cwd, context } = invocation;
  const app = stringFlag(values, 'app');
  const environment = stringFlag(values, 'env');
  const apiUrl = stringFlag(values, 'api-url');
  const plan = planInit(cwd, {
    ...(app === undefined ? {} : { app }),
    ...(environment === undefined ? {} : { environment }),
    ...(apiUrl === undefined ? {} : { apiUrl }),
  });
  const serverFile =
    plan.files.find((file) => file.path.endsWith('/server.ts'))?.path ?? DEFAULTS.server;
  const apply = values['apply'] === true;
  if (context.json && !apply) {
    context.stdout(
      JSON.stringify(
        {
          framework: plan.app.framework,
          packageManager: plan.app.packageManager,
          files: plan.files.map(({ path, action, why }) => ({ path, action, why })),
          packages: plan.packages,
          install: plan.install ?? null,
          applied: false,
        },
        null,
        2,
      ),
    );
    return;
  }
  const out = context.json ? (_line: string) => undefined : (line: string) => io.stdout(line);
  out(`eachform init: ${describeApp(plan.app)} in ${cwd}`);
  out('');
  out(apply ? 'Files:' : 'Files it would write:');
  const width = Math.max(...plan.files.map((file) => file.path.length));
  for (const file of plan.files) {
    out(
      `  ${MARK[file.action]} ${file.path.padEnd(width)}  ${file.why}${file.action === 'replace' ? ' (exists and differs)' : file.action === 'same' ? ' (already there)' : ''}`,
    );
  }
  out('Dependencies:');
  out(plan.install === undefined ? '  all present' : `  ${plan.install}`);
  out('');
  if (!apply) {
    out('Nothing was written. Run `npx eachform init --apply` to write these files.');
    return;
  }

  const written: string[] = [];
  const kept: string[] = [];
  for (const file of plan.files) {
    const target = join(cwd, file.path);
    if (file.action === 'same') continue;
    if (file.action === 'replace') {
      // oxlint-disable-next-line no-await-in-loop -- one question per file, in order
      const yes = await confirmedQuietly(io, values, `Replace ${file.path}?`);
      if (!yes) {
        kept.push(file.path);
        continue;
      }
    }
    mkdirSync(dirname(target), { recursive: true });
    if (file.action === 'append') appendFileSync(target, `\n${file.content}`);
    else writeFileSync(target, file.content);
    written.push(file.path);
  }
  if (context.json) {
    context.stdout(
      JSON.stringify(
        {
          framework: plan.app.framework,
          packageManager: plan.app.packageManager,
          files: plan.files.map(({ path, action, why }) => ({ path, action, why })),
          packages: plan.packages,
          install: plan.install ?? null,
          applied: true,
          written,
          kept,
        },
        null,
        2,
      ),
    );
  } else {
    for (const path of written) out(`wrote ${path}`);
    out('');
    for (const line of nextSteps(plan, serverFile)) out(line);
  }
  if (kept.length > 0) {
    throw new CliError(`kept ${kept.join(', ')}: it exists and differs from what init writes`, {
      code: 'EF0003',
      fix: 'Run init in a terminal to confirm each replacement, or pass --yes to replace them.',
    });
  }
}
