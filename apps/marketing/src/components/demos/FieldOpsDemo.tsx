import { RotateCcw } from 'lucide-react';
import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

import { scenarios, type Scenario, type ScenarioId, type Stage } from '../../lib/demo-data.ts';
import { EquipmentPreview } from './EquipmentPreview.tsx';
import { InspectionsPreview } from './InspectionsPreview.tsx';
import { IssueBoardPreview } from './IssueBoardPreview.tsx';
import { StudioPanel } from './StudioPanel.tsx';

const BASE_NAV = ['Dashboard', 'Jobs', 'Schedule', 'Customers'] as const;
const PUBLISH_DELAY_MS = 900;

function scenarioById(id: ScenarioId): Scenario {
  const found = scenarios.find((scenario) => scenario.id === id);
  if (found === undefined) throw new Error(`unknown scenario ${id}`);
  return found;
}

/**
 * The FieldOps concept demo: a fictional host app with Eachform Studio embedded beside it. Three
 * scripted scenarios with synthetic data; every edit stays in component state. Publishing follows
 * each scenario's scripted policy outcome: live at once, or sent to FieldOps for review.
 * Server-rendered with the first scenario, so the page shows a complete example before (or
 * without) hydration.
 */
export function FieldOpsDemo() {
  const [scenarioId, setScenarioId] = useState<ScenarioId>('equipment');
  const [stage, setStage] = useState<Stage>('preview');
  const [resetCount, setResetCount] = useState(0);
  const [announcement, setAnnouncement] = useState('');
  const tabRefs = useRef(new Map<ScenarioId, HTMLButtonElement>());
  const publishTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const scenario = scenarioById(scenarioId);

  useEffect(() => () => clearTimeout(publishTimer.current), []);

  function select(id: ScenarioId, focus = false) {
    clearTimeout(publishTimer.current);
    setScenarioId(id);
    setStage('preview');
    setResetCount((count) => count + 1);
    setAnnouncement(`${scenarioById(id).tab} example, as a draft.`);
    if (focus) tabRefs.current.get(id)?.focus();
  }

  function onTabKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    const index = scenarios.findIndex((item) => item.id === scenarioId);
    const last = scenarios.length - 1;
    const target =
      event.key === 'ArrowRight'
        ? index === last
          ? 0
          : index + 1
        : event.key === 'ArrowLeft'
          ? index === 0
            ? last
            : index - 1
          : event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? last
              : undefined;
    const next = target === undefined ? undefined : scenarios[target];
    if (next === undefined) return;
    event.preventDefault();
    select(next.id, true);
  }

  function publish() {
    setStage('publishing');
    setAnnouncement('Publishing (simulated)…');
    publishTimer.current = setTimeout(() => {
      setStage('published');
      setAnnouncement(
        scenario.policy.kind === 'live'
          ? `Live for ${scenario.tenant} (simulated). Nothing was generated or installed.`
          : 'Sent to FieldOps for review (simulated). Nothing was generated or sent.',
      );
    }, PUBLISH_DELAY_MS);
  }

  function reset() {
    clearTimeout(publishTimer.current);
    setStage('preview');
    setResetCount((count) => count + 1);
    setAnnouncement(`${scenario.tab} example reset to its sample data.`);
  }

  const panelId = 'fieldops-demo-panel';
  const live = stage === 'published' && scenario.policy.kind === 'live';

  return (
    <div className="fieldops-demo">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div
          role="tablist"
          aria-label="Example requests"
          className="flex max-w-full flex-wrap gap-1 rounded-lg bg-night-raised p-1"
        >
          {scenarios.map((item) => {
            const selected = item.id === scenarioId;
            return (
              <button
                key={item.id}
                ref={(node) => {
                  if (node === null) tabRefs.current.delete(item.id);
                  else tabRefs.current.set(item.id, node);
                }}
                type="button"
                role="tab"
                id={`tab-${item.id}`}
                aria-selected={selected}
                aria-controls={panelId}
                tabIndex={selected ? 0 : -1}
                onClick={() => select(item.id)}
                onKeyDown={onTabKeyDown}
                className={`shrink-0 rounded-md px-3.5 py-2 text-[0.95rem] font-[560] whitespace-nowrap transition-colors ${
                  selected
                    ? 'bg-on-night text-night'
                    : 'text-on-night-muted hover:bg-night-raised hover:text-on-night'
                }`}
              >
                {item.tab}
              </button>
            );
          })}
        </div>
        <button
          type="button"
          onClick={reset}
          className="inline-flex items-center gap-2 rounded-md px-3 py-2 text-[0.95rem] text-on-night-muted hover:bg-night-raised hover:text-on-night"
        >
          <RotateCcw aria-hidden="true" size={16} />
          Reset example
        </button>
      </div>

      <output className="sr-only" aria-live="polite">
        {announcement}
      </output>

      <div
        id={panelId}
        role="tabpanel"
        aria-labelledby={`tab-${scenarioId}`}
        className="app-surface mt-4 overflow-hidden rounded-[var(--radius-frame)] border border-night-rule bg-surface text-ink shadow-[0_32px_64px_-32px_rgb(0_0_0/0.55)]"
      >
        {/* FieldOps's own chrome: the host app, not an Eachform dashboard. */}
        <div className="flex h-11 items-center gap-3 bg-night px-4 text-on-night">
          <span className="font-[720] tracking-[-0.02em]">FieldOps</span>
          <span className="truncate text-[0.9rem] text-on-night-muted">{scenario.tenant}</span>
          <span className="ml-auto truncate text-[0.85rem] text-on-night-muted">
            {scenario.requester}
          </span>
        </div>

        <div className="grid lg:grid-cols-[10.5rem_minmax(0,1fr)_21rem]">
          <nav
            aria-label="FieldOps (demo)"
            className="flex flex-wrap gap-1 border-b border-sunken bg-paper p-2 text-[0.9rem] lg:flex-col lg:flex-nowrap lg:border-r lg:border-b-0"
          >
            {BASE_NAV.map((item) => (
              <span
                key={item}
                aria-current={item === scenario.activeNav ? 'page' : undefined}
                className={`shrink-0 rounded-md px-2.5 py-1.5 ${
                  item === scenario.activeNav ? 'bg-sunken font-[560] text-ink' : 'text-graphite'
                }`}
              >
                {item}
              </span>
            ))}
            {scenario.navItem !== null && (
              <span
                aria-current={scenario.navItem === scenario.activeNav ? 'page' : undefined}
                className={`order-first flex shrink-0 items-center justify-between gap-2 rounded-md px-2.5 py-1.5 font-[600] text-marker-ink shadow-[inset_2px_0_0_var(--color-marker)] lg:order-none lg:mt-2 ${
                  live ? 'bg-marker-soft' : 'hatch bg-marker-soft'
                }`}
              >
                {scenario.navItem}
                {!live && (
                  <span className="text-[0.75rem] font-[500] whitespace-nowrap text-graphite">
                    {stage === 'published' ? 'In review' : 'Draft'}
                  </span>
                )}
              </span>
            )}
          </nav>

          <div className="order-2 min-w-0 lg:order-none">
            <PreviewBanner stage={stage} scenario={scenario} />
            <div className="p-4 sm:p-5">
              {scenarioId === 'equipment' && (
                <EquipmentPreview key={resetCount} announce={setAnnouncement} />
              )}
              {scenarioId === 'issues' && (
                <IssueBoardPreview key={resetCount} announce={setAnnouncement} />
              )}
              {scenarioId === 'compliance' && (
                <InspectionsPreview key={resetCount} announce={setAnnouncement} />
              )}
            </div>
          </div>

          <StudioPanel
            scenario={scenario}
            stage={stage}
            onPublish={publish}
            className="order-1 border-b border-sunken lg:order-none lg:border-b-0 lg:border-l"
          />
        </div>
      </div>
    </div>
  );
}

function PreviewBanner({ stage, scenario }: { stage: Stage; scenario: Scenario }) {
  const team = `${scenario.tenant.split(' ')[0] ?? scenario.tenant}’s team`;
  if (stage === 'published' && scenario.policy.kind === 'live') {
    return (
      <p className="border-b border-marker bg-marker-soft px-4 py-2.5 text-[0.9rem] text-marker-ink sm:px-5">
        <strong className="font-[600]">Live (simulated)</strong> for {scenario.audience}. In this
        demo nothing was generated, installed or published.
      </p>
    );
  }
  if (stage === 'published') {
    return (
      <p className="hatch border-b border-rule bg-surface px-4 py-2.5 text-[0.9rem] text-graphite sm:px-5">
        <strong className="font-[600] text-ink">Waiting for FieldOps’s review (simulated).</strong>{' '}
        {team} sees it once FieldOps approves. In this demo nothing was generated, installed or
        published.
      </p>
    );
  }
  return (
    <p className="hatch border-b border-rule bg-surface px-4 py-2.5 text-[0.9rem] text-graphite sm:px-5">
      <strong className="font-[600] text-ink">
        {stage === 'publishing' ? 'Publishing…' : 'Draft'}
      </strong>{' '}
      with sample data. {team} doesn’t see it until it’s published.
    </p>
  );
}
