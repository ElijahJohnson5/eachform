import { router } from '@inertiajs/react';
import { UploadIcon } from 'lucide-react';
import { useId, useState } from 'react';

import { FieldError } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';
import { formatBytes } from '@/lib/format.ts';
import { routes } from '@/lib/routes.ts';
import { BUNDLE_LIMITS, buildBundle, readPicked } from '@/lib/source-bundle.ts';
import type { BundleCheck } from '@/lib/source-bundle.ts';

/**
 * Picks a feature's source directory, checks it in the browser and pushes it as a new draft
 * revision: the same JSON source bundle the CLI sends, posted through Inertia (CSRF header
 * included). The server validates it again and computes the digest.
 */
export function DraftUpload({ org, app, feature }: { org: string; app: string; feature?: string }) {
  const id = useId();
  const [check, setCheck] = useState<BundleCheck | null>(null);
  const [reading, setReading] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [serverError, setServerError] = useState<string | undefined>();

  const pick = async (files: FileList | null) => {
    setServerError(undefined);
    if (files === null || files.length === 0) {
      setCheck(null);
      return;
    }
    setReading(true);
    try {
      setCheck(buildBundle(await readPicked(Array.from(files)), feature));
    } finally {
      setReading(false);
    }
  };

  const push = () => {
    if (check === null || !check.ok) return;
    const { bundle } = check;
    router.post(
      routes.drafts(org, app, bundle.feature),
      { ...bundle },
      {
        onStart: () => setProcessing(true),
        onFinish: () => setProcessing(false),
        onError: (errors) => setServerError(errors['bundle'] ?? Object.values(errors)[0]),
      },
    );
  };

  return (
    <div className="grid gap-3">
      <div className="grid gap-1.5">
        <label htmlFor={`${id}-dir`} className="text-sm font-semibold">
          Feature source directory
        </label>
        <input
          id={`${id}-dir`}
          type="file"
          multiple
          {...{ webkitdirectory: '', directory: '' }}
          className="text-sm text-graphite file:mr-3 file:cursor-pointer file:rounded-md file:border file:border-rule-strong file:bg-surface file:px-2.5 file:py-1 file:text-sm file:font-semibold file:text-ink hover:file:bg-sunken"
          onChange={(event) => void pick(event.target.files)}
          aria-describedby={`${id}-help`}
        />
        <p id={`${id}-help`} className="text-xs text-graphite">
          Pick the directory with <code>feature.json</code>. Only .json, .ts and .md files are sent
          (at most {BUNDLE_LIMITS.maxFiles} files, {formatBytes(BUNDLE_LIMITS.maxFileBytes)} each,{' '}
          {formatBytes(BUNDLE_LIMITS.maxSourceBytes)} in total); dependencies and build output are
          skipped.
        </p>
      </div>
      {reading && <p className="text-sm text-graphite">Reading files…</p>}
      {check !== null && !check.ok && (
        <div
          role="alert"
          className="grid gap-1 rounded-md border-l-3 border-halted bg-halted-soft p-3 text-sm"
        >
          <p className="font-semibold text-halted">This directory cannot be pushed:</p>
          <ul className="list-disc pl-5">
            {check.problems.map((problem) => (
              <li key={problem}>{problem}</li>
            ))}
          </ul>
        </div>
      )}
      {check !== null && check.ok && (
        <div className="grid gap-1 rounded-md border border-rule bg-sunken/60 p-3 text-sm">
          <p>
            <code className="font-semibold">{check.bundle.feature}</code>:{' '}
            {Object.keys(check.bundle.files).length} files, {formatBytes(check.totalBytes)}
          </p>
          <ul className="max-h-40 overflow-y-auto font-mono text-xs text-graphite">
            {Object.keys(check.bundle.files).map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </div>
      )}
      {check !== null && check.skipped.length > 0 && (
        <details className="text-xs text-graphite">
          <summary>{check.skipped.length} files skipped (not source)</summary>
          <ul className="max-h-32 overflow-y-auto font-mono">
            {check.skipped.slice(0, 200).map((path) => (
              <li key={path}>{path}</li>
            ))}
          </ul>
        </details>
      )}
      <FieldError message={serverError} />
      <Button
        type="button"
        className="w-fit"
        disabled={check === null || !check.ok || processing}
        onClick={push}
      >
        <UploadIcon /> {processing ? 'Pushing…' : 'Push as a new draft'}
      </Button>
    </div>
  );
}
