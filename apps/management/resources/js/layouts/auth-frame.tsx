import type { ReactNode } from 'react';

import { BrandMark } from '@/layouts/app-layout.tsx';

/** What happens to a feature between an engineer's push and a tenant seeing it, in order. */
const CUSTODY: { step: string; detail: string }[] = [
  { step: 'Source pushed', detail: 'An immutable draft revision, addressed by its digest.' },
  { step: 'Built in isolation', detail: 'A disposable worker compiles and tests it, offline.' },
  { step: 'Approved by digest', detail: 'A publisher signs the exact artifact they reviewed.' },
  { step: 'Installed per tenant', detail: 'Explicitly, with only the grants you choose.' },
  { step: 'Acknowledged', detail: 'Each runtime reports the signed generation it activated.' },
];

/** The frame of the signed-out pages (sign in, invitations). */
export function AuthFrame({ children }: { children: ReactNode }) {
  return (
    <main className="grid min-h-screen bg-paper text-ink lg:grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
      <aside className="hidden flex-col justify-between bg-[#11152a] p-12 text-[#e6e8f1] lg:flex">
        <div className="flex items-center gap-2.5">
          <svg viewBox="0 0 24 24" aria-hidden className="size-7">
            <rect x="2" y="2" width="20" height="20" rx="4" fill="#e6e8f1" />
            <rect x="12" y="12" width="7" height="7" rx="1.5" fill="#7c5cff" />
          </svg>
          <span className="text-lg font-bold tracking-[-0.01em]">Adaptive</span>
        </div>
        <div className="grid max-w-md gap-8">
          <p className="text-[1.7rem] leading-snug font-bold tracking-[-0.02em] text-balance">
            Customer-specific features, delivered with a chain of custody.
          </p>
          <ol className="grid gap-0">
            {CUSTODY.map(({ step, detail }, index) => (
              <li key={step} className="grid grid-cols-[1.75rem_1fr] gap-x-3">
                <span className="flex flex-col items-center">
                  <span className="flex size-6 items-center justify-center rounded-full border border-[#7c5cff]/70 font-mono text-[0.72rem] text-[#c3b6ff]">
                    {index + 1}
                  </span>
                  {index < CUSTODY.length - 1 && (
                    <span aria-hidden className="w-px flex-1 bg-[#7c5cff]/35" />
                  )}
                </span>
                <span className="grid gap-0.5 pb-5">
                  <span className="font-semibold">{step}</span>
                  <span className="text-sm text-[#9aa1b6]">{detail}</span>
                </span>
              </li>
            ))}
          </ol>
        </div>
        <p className="text-sm text-[#9aa1b6]">Management console</p>
      </aside>
      <div className="flex items-center justify-center px-6 py-12">
        <div className="grid w-full max-w-sm gap-7">
          <div className="flex items-center gap-2.5 lg:hidden">
            <BrandMark />
            <span className="text-lg font-bold">Adaptive</span>
          </div>
          {children}
        </div>
      </div>
    </main>
  );
}
