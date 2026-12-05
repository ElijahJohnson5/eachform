import { Link } from '@inertiajs/react';
import { cn } from 'cn';
import { CheckIcon } from 'lucide-react';
import type { ReactNode } from 'react';

import { CodeBlock, Section } from '@/components/common.tsx';
import { routes } from '@/lib/routes.ts';

/** One environment's setup (src/actions/console_setup.rs `Setup`). */
export interface Setup {
  environment: string;
  isTest: boolean;
  contract: boolean;
  catalog: boolean;
  policy: boolean;
  tenant: boolean;
}

interface Step {
  done: boolean;
  title: string;
  why: string;
  commands?: string;
  action?: { href: string; label: string };
}

function steps(org: string, app: string, setup: Setup): Step[] {
  const env = setup.environment;
  return [
    {
      done: setup.contract,
      title: 'Upload your app’s contract',
      why: 'It lists what features may read and change in your app. Run these in your app’s directory:',
      commands: `eachform link --app ${app} --env ${env}\neachform contracts sync`,
    },
    {
      done: setup.catalog,
      title: 'Register the capability catalog',
      why: 'It describes your app’s records and actions in words tenants and reviewers read. The same command uploads it next to the contract:',
      commands: 'eachform contracts sync',
    },
    {
      done: setup.policy,
      title: 'Choose a publish policy',
      why: 'It decides which tenant changes go live on their own and which come to you. Until you choose, every change waits for your review.',
      commands: 'eachform policy preset recommended',
      action: { href: routes.policy(org, app, env), label: 'Compare policies' },
    },
    setup.isTest
      ? {
          done: setup.tenant,
          title: 'Map a tenant',
          why: 'Nothing reaches a tenant until your app maps it here. In a test environment, running your app locally maps your dev tenant:',
          commands: 'eachform dev',
        }
      : {
          done: setup.tenant,
          title: 'Map a tenant',
          why: 'Nothing reaches a tenant until it is mapped here. Add the tenants your app serves by the id your app knows them by.',
          action: { href: routes.environment(org, app, env), label: 'Add a tenant' },
        },
  ];
}

/**
 * The short, ordered checklist of a new environment: what to run or choose next, and what is
 * already done. Shown on the application's overview until every step is done.
 */
export function SetupChecklist({ org, app, setup }: { org: string; app: string; setup: Setup }) {
  const list = steps(org, app, setup);
  const next = list.findIndex((step) => !step.done);
  const left = list.filter((step) => !step.done).length;
  return (
    <Section
      title={`Set up ${setup.environment}`}
      description={`${left === 1 ? 'One step' : `${left} steps`} before tenants can use features here. Each one checks itself off when the Console sees it.`}
      actions={
        <Link
          href={routes.guide(org, app, setup.environment)}
          className="text-sm text-graphite underline decoration-rule-strong underline-offset-4 hover:text-ink"
        >
          The full integration guide
        </Link>
      }
    >
      <ol className="grid">
        {list.map((step, index) => (
          <StepItem key={step.title} number={index + 1} step={step} current={index === next} />
        ))}
      </ol>
    </Section>
  );
}

function StepItem({ number, step, current }: { number: number; step: Step; current: boolean }) {
  let body: ReactNode = null;
  if (!step.done) {
    body = (
      <div className="grid gap-2.5">
        <p className="max-w-[68ch] text-sm text-pretty text-graphite">{step.why}</p>
        {step.commands !== undefined && <CodeBlock code={step.commands} className="max-w-xl" />}
        {step.action !== undefined && (
          <Link
            href={step.action.href}
            className="w-fit text-sm font-semibold underline decoration-rule-strong underline-offset-4 hover:decoration-ink"
          >
            {step.action.label}
          </Link>
        )}
      </div>
    );
  }
  return (
    <li className="grid grid-cols-[1.75rem_minmax(0,1fr)] gap-x-3 border-b border-rule/70 py-3 first:pt-0 last:border-b-0 last:pb-0">
      <span
        aria-hidden
        className={cn(
          'mt-px flex size-6 items-center justify-center rounded-full border text-xs font-semibold tabular-nums',
          step.done
            ? 'border-synced bg-synced text-white'
            : current
              ? 'border-ink text-ink'
              : 'border-rule-strong text-graphite',
        )}
      >
        {step.done ? <CheckIcon className="size-3.5" strokeWidth={3} /> : number}
      </span>
      <div className="grid gap-1.5">
        <p className={cn('leading-6', step.done ? 'text-graphite' : 'font-semibold')}>
          {step.title}
          {!step.done && <span className="sr-only"> (not done yet)</span>}
          {step.done && <span className="ml-2 text-xs text-synced">Done</span>}
        </p>
        {body}
      </div>
    </li>
  );
}
