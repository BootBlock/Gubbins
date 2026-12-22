import { useEffect, useRef } from 'react';
import { Banner, Button } from '@/components/foundry';
import { RefreshIcon } from '@/components/icons';
import { useT } from '@/features/i18n';
import { describeMissedParts, type RestoreShortfall } from './restore-shortfall';

/**
 * The only thing to show after a restore that this page cannot use yet: what is missing, and the reload.
 *
 * It replaces the controls round it, and does not join them. The database that they work on is replaced and
 * its worker is gone. The stores also hold the settings from before the restore, and the next change to one
 * would save all of them over the restored ones.
 */
export function RestoredReload({
  shortfall,
  withHeading = true,
}: {
  readonly shortfall: RestoreShortfall;
  /** False on a screen whose own title says that the data was restored. */
  readonly withHeading?: boolean;
}) {
  const t = useT();
  const reloadRef = useRef<HTMLButtonElement>(null);
  // The button that was pressed is gone, and the focus went with it.
  useEffect(() => reloadRef.current?.focus(), []);

  return (
    <div className="flex flex-col gap-3">
      <Banner tone="warning" role="alert" heading={withHeading ? t('restore.result.heading') : undefined}>
        <div className="space-y-2">
          {describeMissedParts(t, shortfall).map((sentence) => (
            <p key={sentence}>{sentence}</p>
          ))}
          <p className="text-foreground">
            {t(shortfall.unfinished ? 'restore.result.finish' : 'restore.result.reload')}
          </p>
        </div>
      </Banner>
      <Button
        ref={reloadRef}
        variant="primary"
        onClick={() => location.reload()}
        data-testid="reload-after-partial-restore"
      >
        <RefreshIcon /> {t('restore.result.reloadAction')}
      </Button>
    </div>
  );
}
