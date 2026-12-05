import { eachform, useStudio } from '../../../../src/server/eachform.ts';
import { studioHandlers } from '../../../../src/server/studio.ts';

// The one Eachform route (ADR-0032): slots, submit, pages, page-submit and Studio under
// /api/eachform/. The SDK checks the CSRF header and origin, takes tenant and actor from our
// session (resolveContext), asks the runtime which panels and pages apply and resolves their data
// with our resolvers; Studio goes to our relay in src/server/studio.ts (503 when it is not
// configured). The browser never talks to the runtime.
useStudio(studioHandlers);

export const runtime = 'nodejs';
export const GET = eachform.handler;
export const POST = eachform.handler;
