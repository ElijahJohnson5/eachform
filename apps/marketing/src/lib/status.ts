/**
 * The site's evidence vocabulary. Copy, visuals and metadata use exactly these four, so a reader
 * can always tell what exists from what is intended.
 */
export const STATUS = {
  built: {
    label: 'Built',
    description:
      'Implemented and covered by tests in the pre-release codebase. Not yet generally available.',
  },
  developing: {
    label: 'In development',
    description: 'Specified in the current implementation plan. Not complete yet.',
  },
  roadmap: {
    label: 'Roadmap',
    description: 'Longer-term direction. Not scheduled and subject to change.',
  },
  concept: {
    label: 'Concept demo',
    description:
      'Scripted illustration with synthetic data. Nothing is generated, installed or published.',
  },
} as const;

export type StatusKind = keyof typeof STATUS;
