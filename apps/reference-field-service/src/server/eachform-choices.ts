// The app's choice fields as its Eachform contract declares them: each stored value with the words
// the app itself shows for it (`src/ui/format.ts`), as standard JSON Schema `oneOf` branches of
// `const` and `title`. A feature showing a job's status therefore reads "In progress", like the
// job page's own badge, never `in_progress` (ADR-0035, "Host choices").
import { kindLabel, roleLabel, statusLabel } from '../ui/format.ts';

/** A job's status: scheduled and in progress are open work; completed is closed. */
export const JOB_STATUS = {
  type: 'string',
  oneOf: [
    { const: 'scheduled', title: statusLabel('scheduled') },
    { const: 'in_progress', title: statusLabel('in_progress') },
    { const: 'completed', title: statusLabel('completed') },
  ],
} as const;

/** A job's kind. */
export const JOB_KIND = {
  type: 'string',
  oneOf: [
    { const: 'commercial', title: kindLabel('commercial') },
    { const: 'standard', title: kindLabel('standard') },
  ],
} as const;

/** A member's role in the organization. */
export const ROLE = {
  type: 'string',
  oneOf: [
    { const: 'technician', title: roleLabel('technician') },
    { const: 'supervisor', title: roleLabel('supervisor') },
    { const: 'admin', title: roleLabel('admin') },
  ],
} as const;
