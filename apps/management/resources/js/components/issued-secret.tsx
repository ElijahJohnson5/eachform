import { KeyRoundIcon } from 'lucide-react';
import { useState } from 'react';

import { CopyButton } from '@/components/common.tsx';
import { Button } from '@/components/ui/button';

/**
 * A secret the server just minted (a token, a generated password). The server sends it in the
 * one response that created it and never again; once dismissed it is gone from the page too.
 */
export function IssuedSecret({
  title,
  label,
  secret,
}: {
  title: string;
  label: string;
  secret: string;
}) {
  const [visible, setVisible] = useState(true);
  if (!visible) return null;
  return (
    <div
      role="alert"
      className="grid gap-3 rounded-lg border border-drift/40 border-l-4 border-l-drift bg-drift-soft p-4 text-sm"
    >
      <p className="flex items-center gap-2 font-bold">
        <KeyRoundIcon className="size-4 text-drift" aria-hidden />
        {title}
      </p>
      <p className="text-ink">
        Copy it now: it is shown only this once and cannot be retrieved later.
      </p>
      <div className="flex items-center gap-1 rounded-md bg-code px-3 py-2">
        <code
          aria-label={label}
          className="flex-1 font-mono text-[0.82rem] break-all text-code-ink"
        >
          {secret}
        </code>
        <span className="[&_button]:text-code-ink/70 [&_button:hover]:bg-white/10 [&_button:hover]:text-code-ink">
          <CopyButton value={secret} label={`Copy ${label}`} />
        </span>
      </div>
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="w-fit"
        onClick={() => setVisible(false)}
      >
        I have stored it
      </Button>
    </div>
  );
}
