import { cleanup, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ConsoleStudio } from '@/types/index.ts';

import { ConsoleStudioDrawer, CustomizeLauncher } from './console-studio.tsx';

// What `HandleInertiaRequests` shares on an organization's page (D8: `studio` is null for
// viewers and when Studio is off; `canAuthor` only for owners and engineers).
const shared: { eachform: { pageBase: string; studio: ConsoleStudio | null } | null } = {
  eachform: null,
};

vi.mock('@inertiajs/react', () => ({
  usePage: () => ({ props: shared }),
  Link: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

function studio(canAuthor: boolean): ConsoleStudio {
  return {
    endpoint: '/api/eachform/orgs/acme/studio',
    instance: 'instance-for-acme-and-me',
    canAuthor,
    canPublish: true,
    page: '/orgs/acme/customize',
  };
}

function header() {
  return render(
    <>
      <header>
        <nav aria-label="Breadcrumb">Acme</nav>
        <CustomizeLauncher />
      </header>
      <ConsoleStudioDrawer />
    </>,
  );
}

describe('Customize in the Console header', () => {
  beforeEach(() => {
    // Studio asks the relay for its capabilities when it opens; the relay is not the subject.
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response(JSON.stringify({ code: 'studio_not_enabled' }), { status: 403 }),
      ),
    );
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    shared.eachform = null;
  });

  it.each([
    ['an owner or engineer', studio(true), true],
    ['a publisher', studio(false), false],
    ['a viewer', null, false],
  ])('is there for %s: %s', (_who, value, shown) => {
    shared.eachform = { pageBase: '/orgs/acme/custom', studio: value };
    header();
    expect(screen.queryByRole('button', { name: 'Customize' }) !== null).toBe(shown);
  });

  it('is not there with the Console’s features off', () => {
    header();
    expect(screen.queryByRole('button', { name: 'Customize' })).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens Studio in a dialog and gives focus back when it closes', async () => {
    shared.eachform = { pageBase: '/orgs/acme/custom', studio: studio(true) };
    const user = userEvent.setup();
    header();
    const launcher = screen.getByRole('button', { name: 'Customize' });
    expect(launcher.getAttribute('aria-haspopup')).toBe('dialog');
    expect(launcher.getAttribute('aria-expanded')).toBe('false');

    await user.click(launcher);
    const dialog = await screen.findByRole('dialog', { name: 'Customize Eachform' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
    // It asked this organization's relay, with the instance the page was rendered for.
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    const [url, init] = vi.mocked(fetch).mock.calls[0] ?? [];
    expect(url).toBe('/api/eachform/orgs/acme/studio/capabilities');
    expect(new Headers(init?.headers).get('x-eachform-studio-instance')).toBe(
      'instance-for-acme-and-me',
    );

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(launcher);
  });
});
