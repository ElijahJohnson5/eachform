import { KeyRoundIcon } from 'lucide-react';
import { useState } from 'react';

import { CopyButton } from '@/components/common.tsx';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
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
    <Alert variant="warning">
      <KeyRoundIcon />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription className="text-amber-900 dark:text-amber-100">
        <p>Copy it now: it is shown only this once and cannot be retrieved later.</p>
        <div className="flex items-center gap-1 rounded-md bg-background/80 px-2 py-1">
          <code aria-label={label} className="flex-1 font-mono text-xs break-all">
            {secret}
          </code>
          <CopyButton value={secret} label={`Copy ${label}`} />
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
      </AlertDescription>
    </Alert>
  );
}
