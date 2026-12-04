import { validateTree } from '@eachform/react';
import { act, cleanup, render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createSimulatedClient, defaultFixture, panelIdOf } from '@/lib/preview.ts';
import type { PanelFixture, PreviewPanelSpec, SimulatedCall } from '@/lib/preview.ts';

import inspectionPanel from '../../../../../../examples/features/installation-compliance/ui/inspection-panel.json' with { type: 'json' };
import { PreviewSurface } from './preview-surface.tsx';

const validated = validateTree(inspectionPanel);
if (!validated.ok) throw new Error(`example tree is invalid: ${validated.message}`);
const tree = validated.value;

/** The preview's React root inside the host's shadow root. */
function previewRoot(host: HTMLElement): HTMLElement {
  const root = host.shadowRoot?.querySelector<HTMLElement>('[data-preview-root]');
  if (root === null || root === undefined) throw new Error('no preview root');
  return root;
}

const spec: PreviewPanelSpec = {
  feature: 'installation-compliance',
  panelId: panelIdOf('ui/inspection-panel.json'),
  slot: 'job.details.sidebar',
  tree,
};

function setup() {
  const fixtures: Record<string, PanelFixture> = {
    [spec.panelId]: {
      slotContext: { jobId: 'job-1' },
      data: {
        job: {
          id: 'job-1',
          kind: 'commercial',
          valueCents: 750_000,
          status: 'scheduled',
          verifiedPhotoCount: 1,
        },
        inspection: null,
      },
    },
  };
  const calls: SimulatedCall[] = [];
  const client = createSimulatedClient({
    panels: [spec],
    fixtures: () => fixtures,
    onCall: (call) => calls.push(call),
    saveRecord: (panelId, key, record) => {
      fixtures[panelId].data[key] = record;
    },
  });
  return { fixtures, calls, client };
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('preview', () => {
  it('renders the tree with the shared renderer inside its own shadow root', async () => {
    const { client } = setup();
    const { getByTestId } = render(
      <PreviewSurface
        client={client}
        slot={spec.slot}
        slotContext={{ jobId: 'job-1' }}
        onError={() => {}}
      />,
    );
    const root = previewRoot(getByTestId('preview-host'));
    await waitFor(() => expect(root.textContent).toContain('Evidence required'));
    // The panel's markup is not part of the management page's light DOM.
    expect(document.body.textContent).not.toContain('Evidence required');
  });

  it('simulates submits: shows what would be called and never touches the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const xhrSpy = vi.spyOn(XMLHttpRequest.prototype, 'open');
    const beaconSpy = vi.fn<() => boolean>();
    Object.defineProperty(navigator, 'sendBeacon', { value: beaconSpy, configurable: true });
    const { client, calls, fixtures } = setup();

    const { getByTestId } = render(
      <PreviewSurface
        client={client}
        slot={spec.slot}
        slotContext={{ jobId: 'job-1' }}
        onError={() => {}}
      />,
    );
    const view = within(previewRoot(getByTestId('preview-host')));
    await waitFor(() => expect(view.getByLabelText('Wiring checked')).toBeTruthy());

    const user = userEvent.setup();
    await user.click(view.getByLabelText('Wiring checked'));
    await user.click(view.getByRole('button', { name: 'Save inspection' }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toEqual({
      trigger: { kind: 'form', id: 'inspection' },
      record: {
        collection: 'inspections',
        id: 'job-1',
        expectedVersion: null,
        values: { panelsSecured: false, wiringChecked: true, labelsApplied: false, notes: '' },
      },
      action: {
        name: 'jobs.recordInspection',
        input: { jobId: 'job-1', panelsSecured: false, wiringChecked: true, labelsApplied: false },
      },
    });
    // The simulated save updated only the in-memory fixture record.
    expect(fixtures[spec.panelId].data['inspection']).toMatchObject({ id: 'job-1', version: 1 });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSpy).not.toHaveBeenCalled();
    expect(beaconSpy).not.toHaveBeenCalled();
    await act(async () => {});
  });

  it('builds default fixtures from the contract schemas', () => {
    const fixture = defaultFixture(tree, spec.slot, {
      slots: { 'job.details.sidebar': { context: 'JobRef' } },
      resources: { 'jobs.get': { output: 'JobView' } },
      schemas: {
        JobRef: { type: 'object', properties: { jobId: { type: 'string', minLength: 1 } } },
        JobView: {
          type: 'object',
          properties: {
            kind: { enum: ['commercial', 'standard'] },
            valueCents: { type: 'integer', minimum: 0 },
          },
        },
      },
    });
    expect(fixture).toEqual({
      slotContext: { jobId: 'example' },
      data: { job: { kind: 'commercial', valueCents: 0 }, inspection: null },
    });
  });
});
