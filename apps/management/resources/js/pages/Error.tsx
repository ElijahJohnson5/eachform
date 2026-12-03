import { Head, Link } from '@inertiajs/react';

import { BrandMark } from '@/layouts/app-layout.tsx';
import { routes } from '@/lib/routes.ts';

interface Props {
  error: {
    status: number;
    message: string;
  };
}

/** What each status means for someone who followed a link here. */
const HINTS: Record<number, string> = {
  403: 'Your role in this organization does not allow this. An owner can change your role.',
  404: 'It does not exist, or it belongs to an organization you are not a member of.',
  419: 'The page was open too long. Go back, reload it and try again.',
  429: 'Too many attempts. Wait a minute, then try again.',
  503: 'The service is unavailable right now. Try again shortly.',
};

export default function Error({ error }: Props) {
  return (
    <main className="flex min-h-screen items-center justify-center bg-paper px-6 text-ink">
      <Head title={`${error.status}`} />
      <div className="grid max-w-md gap-6">
        <BrandMark />
        <div className="grid gap-2">
          <p className="font-mono text-5xl font-bold text-seal-ink">{error.status}</p>
          <h1 className="text-xl font-bold tracking-[-0.01em]">{error.message}</h1>
          {HINTS[error.status] !== undefined && (
            <p className="text-graphite">{HINTS[error.status]}</p>
          )}
        </div>
        <Link
          href={routes.dashboard()}
          className="w-fit rounded-md border border-ink bg-ink px-3 py-1.5 text-sm font-semibold text-surface hover:bg-ink/85"
        >
          Go to the overview
        </Link>
      </div>
    </main>
  );
}
