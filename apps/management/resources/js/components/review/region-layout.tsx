import { cn } from 'cn';

/** A host card or the feature's own content in a region layout (a `region.replace` fact). */
export type RegionCell = { block: string; label: string } | { content: string };

/** A `region.replace` change fact (ADR-0031), as the policy derived it from the artifacts. */
export interface RegionFact {
  fact: 'region.replace';
  region: string;
  label: string;
  change: 'added' | 'changed' | 'removed';
  rows: RegionCell[][];
  hidden: { block: string; label: string }[];
}

export function isRegionFact(value: unknown): value is RegionFact {
  if (typeof value !== 'object' || value === null) return false;
  const fact: Record<string, unknown> = { ...value };
  return (
    fact['fact'] === 'region.replace' &&
    typeof fact['region'] === 'string' &&
    typeof fact['label'] === 'string' &&
    Array.isArray(fact['rows']) &&
    Array.isArray(fact['hidden'])
  );
}

const cellName = (cell: RegionCell): string =>
  'block' in cell ? cell.label : cell.content === '' ? 'its own content' : cell.content;

const lowerFirst = (text: string): string =>
  /^[A-Z][a-z ]/.test(text) ? `${text.charAt(0).toLowerCase()}${text.slice(1)}` : text;

function and(items: readonly string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items.at(-1) ?? ''}`;
}

/**
 * A layout in one sentence: "Rearranges the job page: Checklist and Equipment side by side,
 * then Photos. Hides Summary."
 */
export function describeRegion(fact: RegionFact): string {
  const place = lowerFirst(fact.label);
  if (fact.change === 'removed') return `Gives ${place} its usual layout back.`;
  const rows = fact.rows.map((row) => {
    const names = row.map(cellName);
    return names.length > 1 ? `${and(names)} side by side` : (names[0] ?? '');
  });
  const order =
    rows.length === 0
      ? ''
      : `: ${rows[0]}${rows.length > 1 ? `, then ${rows.slice(1).join(', then ')}` : ''}`;
  const hidden =
    fact.hidden.length > 0 ? ` Hides ${and(fact.hidden.map((block) => block.label))}.` : '';
  return `${fact.change === 'added' ? 'Rearranges' : 'Changes the layout of'} ${place}${order}.${hidden}`;
}

/**
 * What a request does to the host's screens: each region layout described in a sentence and
 * sketched as the screen's column, the host's cards solid and the feature's own content dashed.
 * Hiding a card is presentation only; the host still decides who sees what.
 */
export function RegionLayouts({ facts }: { facts: readonly RegionFact[] }) {
  if (facts.length === 0) return null;
  return (
    <div className="grid gap-5">
      {facts.map((fact) => (
        <figure key={fact.region} className="grid gap-3" data-testid="region-layout">
          <figcaption className="text-[0.95rem] leading-relaxed text-pretty">
            {describeRegion(fact)}
          </figcaption>
          {fact.change === 'removed' ? null : (
            <div
              className="grid gap-2 rounded-md border border-rule bg-sunken p-3"
              // The sentence above says all of it; the sketch is for the eye.
              aria-hidden
              data-testid="region-sketch"
            >
              {fact.rows.map((row, index) => (
                <div
                  // Rows have no identity beyond their position in the layout.
                  // oxlint-disable-next-line react/no-array-index-key
                  key={index}
                  className={cn(
                    'grid gap-2',
                    row.length === 2 && 'sm:grid-cols-2',
                    row.length === 3 && 'sm:grid-cols-3',
                  )}
                >
                  {row.map((cell) => (
                    <div
                      key={'block' in cell ? `block:${cell.block}` : `content:${cell.content}`}
                      className={cn(
                        'flex min-h-11 items-center rounded px-3 text-sm',
                        'block' in cell
                          ? 'border border-rule-strong bg-surface font-medium'
                          : 'border border-dashed border-seal bg-seal-soft',
                      )}
                    >
                      {'block' in cell ? cell.label : cellName(cell)}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          )}
          {fact.hidden.length > 0 ? (
            <p className="text-sm text-graphite">
              Hiding a card only changes the layout; who may see the job’s details is still up to
              the app.
            </p>
          ) : null}
        </figure>
      ))}
    </div>
  );
}
