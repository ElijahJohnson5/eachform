import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';

import { ApprovalDialog } from './approval-dialog.tsx';
import { DiffView } from './diff-view.tsx';
import { DraftUpload } from './draft-upload.tsx';
import { IssuedSecret } from './issued-secret.tsx';

afterEach(cleanup);

const DIGEST = `sha256:${'ab'.repeat(32)}`;

describe('ApprovalDialog', () => {
  it('shows the exact digest, permissions and collections, and posts that digest', async () => {
    const user = userEvent.setup();
    render(
      <ApprovalDialog
        org="acme"
        app="fieldservice"
        target={{
          buildRunId: '0190a1b2-0000-7000-8000-000000000001',
          digest: DIGEST,
          version: '1.1.0',
          feature: 'installation-compliance',
          permissions: ['inspections.write', 'jobs.read'],
          collections: ['inspections'],
          hooks: ['job.beforeComplete'],
        }}
      />,
    );
    await user.click(screen.getByRole('button', { name: 'Approve' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('approval-digest').textContent).toBe(DIGEST);
    for (const name of ['inspections.write', 'jobs.read', 'inspections', 'job.beforeComplete']) {
      expect(within(dialog).getByText(name)).toBeTruthy();
    }
    const hidden = dialog.querySelector<HTMLInputElement>('input[name="artifact_digest"]');
    expect(hidden?.value).toBe(DIGEST);
    expect(dialog.querySelector('form')?.getAttribute('action')).toBe(
      '/orgs/acme/apps/fieldservice/builds/0190a1b2-0000-7000-8000-000000000001/approval',
    );
  });
});

describe('IssuedSecret', () => {
  it('shows the secret until it is dismissed, then never again', async () => {
    const user = userEvent.setup();
    render(<IssuedSecret title="Token created" label="token" secret="adp_u_secret" />);
    expect(screen.getByLabelText('token').textContent).toBe('adp_u_secret');
    expect(screen.getByText(/shown only this once/)).toBeTruthy();
    await user.click(screen.getByRole('button', { name: 'I have stored it' }));
    expect(screen.queryByText('adp_u_secret')).toBeNull();
  });
});

describe('DiffView', () => {
  it('renders added and removed lines and collapses unchanged files', () => {
    const { container } = render(
      <DiffView
        base={{ 'feature.json': '{\n  "version": "1.0.0"\n}\n', 'same.md': 'x\n' }}
        head={{ 'feature.json': '{\n  "version": "1.1.0"\n}\n', 'same.md': 'x\n' }}
      />,
    );
    expect(screen.getByText('1 of 2 files differ.')).toBeTruthy();
    const added = container.querySelectorAll('tr[data-kind="add"]');
    const removed = container.querySelectorAll('tr[data-kind="del"]');
    expect([...added].map((row) => row.textContent)).toEqual(['2+  "version": "1.1.0"']);
    expect([...removed].map((row) => row.textContent)).toEqual(['2−  "version": "1.0.0"']);
    const unchanged = screen.getByText('same.md').closest('details');
    expect(unchanged?.open).toBe(false);
  });
});

function pick(input: HTMLElement, files: { path: string; text: string }[]) {
  const list = files.map(({ path, text }) => {
    const file = new File([text], path.split('/').at(-1)!);
    Object.defineProperty(file, 'webkitRelativePath', { value: `picked/${path}` });
    return file;
  });
  fireEvent.change(input, { target: { files: list } });
}

describe('DraftUpload', () => {
  it('refuses a directory that breaks the bundle rules before anything is sent', async () => {
    render(<DraftUpload org="acme" app="fieldservice" feature="installation-compliance" />);
    const input = screen.getByLabelText('Feature source directory');
    pick(input, [
      { path: 'feature.json', text: '{"id":"other-feature"}' },
      { path: 'a/b/c/d/deep.json', text: '{}' },
    ]);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('not "installation-compliance"');
    expect(alert.textContent).toContain('a/b/c/d/deep.json');
    expect(
      screen.getByRole('button', { name: /Push as a new draft/ }).hasAttribute('disabled'),
    ).toBe(true);
  });

  it('lists the files it will push and skips non-source', async () => {
    render(<DraftUpload org="acme" app="fieldservice" />);
    pick(screen.getByLabelText('Feature source directory'), [
      { path: 'feature.json', text: '{"id":"installation-compliance"}' },
      { path: 'ui/panel.json', text: '{}' },
      { path: 'node_modules/x/index.json', text: '{}' },
    ]);
    await waitFor(() => expect(screen.getByText('ui/panel.json')).toBeTruthy());
    expect(screen.getByText('1 files skipped (not source)')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: /Push as a new draft/ }).hasAttribute('disabled'),
    ).toBe(false);
  });
});
