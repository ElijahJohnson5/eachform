'use client';

// Turning one of the organization's own features off for its team, and on again (ADR-0043). The
// button sits on the feature's row in Home and in its History; a dialog says what changes first.
// Turning off never deletes records, and needs no review; turning on again brings back the
// version the organization already published, unless something else took its place meanwhile
// (the control plane's refusal names it).

import { useState } from 'react';
import type { ReactNode } from 'react';

import { featureName } from './format.ts';
import { isRecord, problemText, studioRequest } from './request.ts';
import { useStudioSession } from './session.tsx';
import { switchAction } from './status.ts';
import type { SwitchAction } from './status.ts';
import { turnOffWords, turnOnWords } from './turn-off-words.ts';
import type { FeatureState } from './types.ts';
import { Dialog, Icon } from './ui.tsx';

function readSwitched(feature: string) {
  return (value: unknown): true | undefined =>
    isRecord(value) && value['feature'] === feature ? true : undefined;
}

function SwitchDialog({
  feature,
  action,
  onClose,
}: {
  readonly feature: FeatureState;
  readonly action: SwitchAction;
  readonly onClose: () => void;
}): ReactNode {
  const { client, refresh, fail, words } = useStudioSession();
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = featureName(feature.feature, feature.name);
  const places = feature.active?.places;
  const text =
    action === 'turn-off'
      ? turnOffWords(name, places, words.provider)
      : turnOnWords(name, feature.active?.version ?? '', places);
  const send = async () => {
    setSending(true);
    setProblem(null);
    try {
      await studioRequest(
        client,
        `features/${feature.feature}/${action}`,
        'POST',
        readSwitched(feature.feature),
        { body: { expectedArtifactDigest: feature.active?.artifactDigest ?? '' } },
      );
      await refresh();
      onClose();
    } catch (error) {
      fail(error);
      setProblem(problemText(error));
    } finally {
      setSending(false);
    }
  };
  return (
    <Dialog
      title={text.title}
      onClose={onClose}
      testId={`${action}-dialog`}
      footer={
        <>
          {/* Once refused, the dialog offers only the way out: the refusal says what to do first. */}
          <button
            type="button"
            className={problem ? 'ef-button ef-button--primary' : 'ef-button'}
            onClick={onClose}
          >
            {text.cancel}
          </button>
          {problem ? null : (
            <button
              type="button"
              className="ef-button ef-button--primary"
              data-testid={`${action}-confirm`}
              aria-disabled={sending || undefined}
              onClick={() => {
                if (!sending) void send();
              }}
            >
              {sending ? text.working : text.confirm}
            </button>
          )}
        </>
      }
    >
      {text.body.map((line) => (
        <p key={line}>{line}</p>
      ))}
      <p className="ef-kept">
        <Icon name="check" />
        <span>{text.kept}</span>
      </p>
      <p className="ef-hint">{text.hint}</p>
      {problem ? (
        <p className="ef-notice ef-notice--danger" role="alert" data-testid="studio-problem">
          {problem}
        </p>
      ) : null}
    </Dialog>
  );
}

/**
 * "Turn off" for one of the organization's own live features, or "Turn on again" after an admin
 * of the organization turned it off; nothing for anyone who can't publish, provider features, or
 * a feature the provider turned off.
 */
export function SwitchButton({ feature }: { readonly feature: FeatureState }): ReactNode {
  const { words } = useStudioSession();
  const [open, setOpen] = useState(false);
  const action = switchAction(feature, words);
  if (action === null) return null;
  const name = featureName(feature.feature, feature.name);
  const off = action === 'turn-off';
  return (
    <>
      <button
        type="button"
        className={off ? 'ef-button ef-button--quiet' : 'ef-button ef-button--primary'}
        data-testid={action}
        aria-label={off ? `Turn off ${name} for your team` : `Turn ${name} on again`}
        onClick={() => setOpen(true)}
      >
        {off ? 'Turn off' : 'Turn on again'}
      </button>
      {open ? (
        <SwitchDialog feature={feature} action={action} onClose={() => setOpen(false)} />
      ) : null}
    </>
  );
}
