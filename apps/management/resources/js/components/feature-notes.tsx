import { RelativeTime, Section } from '@/components/common.tsx';

/** An internal note on a feature, added by one of the organization's own Console features. */
export interface FeatureNote {
  id: string;
  body: string;
  author: string | null;
  createdAt: string;
}

/**
 * The feature's internal notes, newest first. Notes come from the organization's own Console
 * pages (`features.addNote`), so there is nothing to show, and no section, until one adds some.
 */
export function FeatureNotes({ notes }: { notes: FeatureNote[] }) {
  if (notes.length === 0) return null;
  return (
    <Section
      title="Notes"
      description="Added by your organization’s own Console pages. Every member sees them."
    >
      <ol className="grid max-w-prose gap-3" aria-label="Notes, newest first">
        {notes.map((note) => (
          <li key={note.id} className="grid gap-1 border-l-2 border-rule-strong pl-3">
            <p className="text-sm whitespace-pre-line break-words">{note.body}</p>
            <p className="text-xs text-graphite">
              {note.author ?? 'A former member'}, <RelativeTime value={note.createdAt} />
            </p>
          </li>
        ))}
      </ol>
    </Section>
  );
}
