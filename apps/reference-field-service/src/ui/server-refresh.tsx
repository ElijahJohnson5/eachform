'use client';

// When something on the server changed (a feature form saved, or Studio saw a version go live,
// restored or turned off), refresh our server components: the header's feature pages and any
// page the router cached (Back after a save shows the new record, not the cached page).

import { ServerStateProvider } from '@eachform/react';
import { useRouter } from 'next/navigation';
import type { ReactNode } from 'react';

export function ServerRefresh({ children }: { readonly children: ReactNode }): ReactNode {
  const router = useRouter();
  return <ServerStateProvider onChange={() => router.refresh()}>{children}</ServerStateProvider>;
}
