// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { userEvent } from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EachformStudioDrawer, MIN_WIDTH, StudioLauncher } from './drawer.tsx';
import { drawerStore, useStudio } from './store.ts';
import { connectedRoutes, stubRelay } from './test-relay.ts';

beforeEach(() => {
  localStorage.clear();
  stubRelay(connectedRoutes());
});
afterEach(() => {
  cleanup();
  act(() => drawerStore.close());
  vi.unstubAllGlobals();
});

// A launcher on a page without a surface: Home is the general one (`page-home.test.tsx` has the
// page's own).
function Host({ drawer = true }: { readonly drawer?: boolean }) {
  return (
    <>
      <header>
        <a href="#main">Jobs</a>
        <StudioLauncher />
      </header>
      {drawer ? <EachformStudioDrawer provider="FieldOps" /> : null}
    </>
  );
}

function Opener() {
  const studio = useStudio();
  return (
    <button type="button" onClick={() => studio.open({ surface: 'settings' })}>
      {studio.available ? 'Open Studio' : 'No Studio'}
    </button>
  );
}

describe('the Studio drawer', () => {
  it('has a launcher only where a drawer is mounted', () => {
    render(<Host drawer={false} />);
    expect(screen.queryByRole('button', { name: 'Customize' })).toBeNull();
    cleanup();
    render(<Host />);
    expect(screen.getByRole('button', { name: 'Customize' })).toBeDefined();
    // Nothing of Studio renders (or fetches) before the first open.
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('opens as a labelled modal dialog with focus inside, and closes on Escape', async () => {
    render(<Host />);
    const launcher = screen.getByRole('button', { name: 'Customize' });
    await userEvent.click(launcher);
    const dialog = await screen.findByRole('dialog', { name: 'Customize FieldOps' });
    expect(dialog.getAttribute('aria-modal')).toBe('true');
    expect(launcher.getAttribute('aria-expanded')).toBe('true');
    await waitFor(() =>
      expect(document.activeElement).toBe(
        screen.getByRole('heading', { name: 'Customize FieldOps' }),
      ),
    );
    await screen.findByLabelText('What do you want to change?');

    await userEvent.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(launcher);
    expect(launcher.getAttribute('aria-expanded')).toBe('false');
  });

  it('keeps Tab inside the drawer', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const dialog = await screen.findByRole('dialog', { name: 'Customize FieldOps' });
    await screen.findByLabelText('What do you want to change?');
    for (let step = 0; step < 25; step += 1) {
      // Each press depends on where the last one left focus.
      // oxlint-disable-next-line no-await-in-loop
      await userEvent.tab();
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
    for (let step = 0; step < 10; step += 1) {
      // oxlint-disable-next-line no-await-in-loop
      await userEvent.tab({ shift: true });
      expect(dialog.contains(document.activeElement)).toBe(true);
    }
  });

  it('closes with its close button and keeps Studio’s state for the next open', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const prompt = await screen.findByLabelText('What do you want to change?');
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
    await userEvent.type(prompt, 'Half-written idea');
    await userEvent.click(screen.getByRole('button', { name: 'Close Customize FieldOps' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    expect(
      (await screen.findByLabelText<HTMLTextAreaElement>('What do you want to change?')).value,
    ).toBe('Half-written idea');
  });

  it('resizes from the keyboard and remembers the width', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const handle = await screen.findByRole('separator', { name: 'Resize Studio' });
    // Opening moves focus to the title; take it to the handle after that.
    await waitFor(() => expect(document.activeElement?.tagName).toBe('H2'));
    const before = Number(handle.getAttribute('aria-valuenow'));
    handle.focus();
    await userEvent.keyboard('{ArrowLeft}');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before + 16);
    await userEvent.keyboard('{Shift>}{ArrowRight}{/Shift}');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(before + 16 - 64);
    await userEvent.keyboard('{Home}');
    expect(Number(handle.getAttribute('aria-valuenow'))).toBe(MIN_WIDTH);
    expect(localStorage.getItem('eachform.studio.drawerWidth')).toBe(String(MIN_WIDTH));
    cleanup();

    act(() => drawerStore.close());
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    const again = await screen.findByRole('separator', { name: 'Resize Studio' });
    expect(Number(again.getAttribute('aria-valuenow'))).toBe(MIN_WIDTH);
  });

  it('opens from useStudio() with the surface it was opened for', async () => {
    render(
      <>
        <Opener />
        <EachformStudioDrawer provider="FieldOps" theme="dark" />
      </>,
    );
    await userEvent.click(await screen.findByRole('button', { name: 'Open Studio' }));
    const dialog = await screen.findByRole('dialog', { name: 'Customize FieldOps' });
    expect(dialog.closest('.ef-root')?.getAttribute('data-theme')).toBe('dark');
    expect(drawerStore.get().entry).toEqual({ surface: 'settings' });
  });

  it('steps aside to show the page behind it, and comes back on Escape', async () => {
    render(<Host />);
    await userEvent.click(screen.getByRole('button', { name: 'Customize' }));
    await screen.findByRole('dialog', { name: 'Customize FieldOps' });
    act(() => drawerStore.peek());
    // Not modal now: the page is usable, one bar says what is shown and brings Studio back.
    expect(screen.queryByRole('dialog')).toBeNull();
    const back = screen.getByRole('button', { name: 'Back to Studio' });
    expect(screen.getByRole('region', { name: 'Studio' }).textContent).toContain(
      'Nothing you do here is saved.',
    );
    await waitFor(() => expect(document.activeElement).toBe(back));
    await userEvent.keyboard('{Escape}');
    await screen.findByRole('dialog', { name: 'Customize FieldOps' });
    expect(drawerStore.get()).toMatchObject({ open: true, peeking: false });
  });
});
