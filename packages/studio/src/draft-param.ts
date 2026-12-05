// Not a client module, so server components (a host's page route) read the real value: a
// constant exported from a 'use client' module reaches them as a client reference.

/** The query parameter naming the conversation whose draft a page route shows (E4). */
export const DRAFT_PREVIEW_PARAM = 'eachform-preview';
