'use client';

// Studio's full-screen states: opening, and a connection problem with one sentence and one way
// forward. A changed organization asks for a reload, which follows the host session.

import type { ReactNode } from 'react';

import { useStudioConfig } from './config.tsx';
import { CONTEXT_CHANGED } from './request.ts';
import { Busy, Icon } from './ui.tsx';

export function Connecting(): ReactNode {
  return (
    <div className="ef-state" aria-busy="true">
      <Busy label="Opening Studio…" />
    </div>
  );
}

function heading(code: string, provider: string): string {
  switch (code) {
    case CONTEXT_CHANGED:
      return 'Your organization changed';
    case 'studio_not_enabled':
      return 'Studio isn’t on for your organization';
    case 'studio_author_required':
      return 'You need administrator access';
    case 'studio_not_configured':
      return `${provider} hasn’t connected Studio yet`;
    default:
      return 'Studio can’t connect right now';
  }
}

/** What to do next; the heading already says what happened. Unknown refusals keep their message. */
function nextStep(code: string, provider: string, message: string): string {
  switch (code) {
    case CONTEXT_CHANGED:
      return 'You switched organizations in another tab. Reload to customize the one you’re in now.';
    case 'studio_not_enabled':
      return `Ask ${provider} to turn Studio on for your organization.`;
    case 'studio_author_required':
      return 'Sign in as one of your organization’s administrators to customize it.';
    case 'studio_not_configured':
      return 'Customizing appears here once it’s set up.';
    case 'studio_unavailable':
      return 'Your live version keeps running and your drafts are kept. Try again in a moment.';
    default:
      return message;
  }
}

export function ConnectionState({
  code,
  message,
  onRetry,
}: {
  readonly code: string;
  readonly message: string;
  readonly onRetry: () => void;
}): ReactNode {
  const { provider } = useStudioConfig();
  const changed = code === CONTEXT_CHANGED;
  return (
    <div className="ef-state ef-state--problem" data-testid="studio-connection" data-code={code}>
      <span className="ef-state__mark" aria-hidden="true">
        <Icon name="alert" />
      </span>
      <h2 className="ef-state__title" data-screen-heading tabIndex={-1}>
        {heading(code, provider)}
      </h2>
      <p className="ef-state__text" role="alert">
        {nextStep(code, provider, message)}
      </p>
      <button
        type="button"
        className="ef-button ef-button--primary"
        onClick={() => (changed ? window.location.reload() : onRetry())}
      >
        {changed ? 'Reload Studio' : 'Try again'}
      </button>
    </div>
  );
}
