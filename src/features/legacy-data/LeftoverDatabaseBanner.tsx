import { useEffect, useState } from 'react';
import { Banner, Button, Markdown, Modal, escapeMarkdown, useToast } from '@/components/foundry';
import { CheckIcon, DatabaseIcon } from '@/components/icons';
import { useConfirmSaved } from '@/components/useConfirmSaved';
import type { LeftoverDatabase } from '@/db/rpc/protocol';
import { BACKUP_FILE_KIND, backupFilename } from '@/features/backup/build-backup';
import { useT } from '@/features/i18n';
import { useFeature } from '@/features/modules/useFeature';
import { usePermission } from '@/features/users/usePermission';
import { mayDestroyOriginal, prepareSave } from '@/lib/save-file';
import { whenIdle } from '@/lib/when-idle';
import {
  deleteLeftover,
  dismissLeftover,
  findLeftoverToReport,
  saveLeftover,
  type LeftoverContent,
  type SavedLeftover,
} from './leftover-database';

/** The database that the notice is about, and the last copy that was made of it. */
interface Notice {
  readonly leftover: LeftoverDatabase;
  readonly copy: SavedLeftover | null;
}

const SAVED_HEADINGS = {
  complete: 'legacyDatabase.savedHeading',
  partial: 'legacyDatabase.savedIncompleteHeading',
  stored: 'legacyDatabase.storedHeading',
} as const satisfies Record<LeftoverContent, string>;

/**
 * Tells the user that an old copy of the app keeps a database that is not in this inventory.
 *
 * It offers a copy, as a backup that can be merged into this inventory. Only when a complete copy is made does
 * it offer to delete the old database, and it asks first. A browser that cannot confirm a save has the user
 * confirm that too (`lib/save-file.ts`). A new copy can be saved at any time, because a download can be lost.
 */
export function LeftoverDatabaseBanner() {
  const t = useT();
  const { show } = useToast();
  const { confirmSaved, confirmSavedDialog } = useConfirmSaved();
  const mayCopy = usePermission('backup:read');
  const mayRestore = usePermission('backup:write');
  const mayDelete = usePermission('storage:write');
  const isSyncOn = useFeature('sync');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [isAsking, setIsAsking] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mayCopy) return;
    let cancelled = false;
    // The worker does one thing at a time, and the first screen needs it more.
    const cancel = whenIdle(() => {
      void lookForLeftover().then((found) => {
        if (!cancelled) setNotice(found);
      });
    });
    return () => {
      cancelled = true;
      cancel();
    };
  }, [mayCopy]);

  if (!mayCopy || !notice) return null;
  const { leftover, copy } = notice;

  async function run(kind: 'save' | 'delete', failure: string, action: () => Promise<void>) {
    setBusy(kind);
    setError(null);
    try {
      await action();
    } catch (cause) {
      console.error(`[itemgubbins] could not ${kind} the old database`, cause);
      setError(failure);
    } finally {
      setBusy(null);
    }
  }

  const save = () =>
    run('save', t('legacyDatabase.saveFailed'), async () => {
      // First, while the click still lets the browser ask where the file goes.
      const saver = await prepareSave(backupFilename('gubbins-old-database'), BACKUP_FILE_KIND);
      if (saver) setNotice({ leftover, copy: await saveLeftover(leftover, saver) });
    });

  const remove = (saved: SavedLeftover) =>
    run('delete', t('legacyDatabase.deleteFailed'), async () => {
      setIsAsking(false);
      const { outcome, saver } = saved;
      if (!(await mayDestroyOriginal(outcome, { saver, confirmUnverified: confirmSaved }))) return;
      const result = await deleteLeftover(leftover, saved);
      if (result === 'changed') setError(t('legacyDatabase.changed'));
      else {
        show({
          tone: 'success',
          icon: <CheckIcon />,
          heading: t('legacyDatabase.deleted'),
          message: t('legacyDatabase.deletedBody'),
        });
      }
      // It is another one now, or it is gone. The old app can also have left one in each store.
      setNotice(await lookForLeftover());
    });

  const isDeletable = copy?.content === 'complete' && mayDelete;
  /** What to tell the user about the file: what it is, how to use it, and what happens to the original. */
  const describe = (saved: SavedLeftover): string => {
    const { content, saver, missingPhotos } = saved;
    const file = [t('legacyDatabase.savedFile', { vars: { filename: escapeMarkdown(saver.filename) } })];
    if (content === 'partial') file.push(t('legacyDatabase.savedIncompleteBody'));
    if (content === 'stored') file.push(t('legacyDatabase.storedBody'));
    if (missingPhotos > 0) file.push(t('legacyDatabase.missingPhotos', { vars: { count: missingPhotos } }));

    const use: string[] = [];
    if (content !== 'stored') {
      if (!mayRestore) use.push(t('legacyDatabase.restoreNotAllowed'));
      else {
        if (!isSyncOn) use.push(t('legacyDatabase.restoreModuleOff'));
        use.push(t('legacyDatabase.restore'));
      }
    }
    if (content !== 'complete') use.push(t('legacyDatabase.staysHere'));
    else use.push(t(mayDelete ? 'legacyDatabase.mayDelete' : 'legacyDatabase.mayNotDelete'));
    return [file, use].map((sentences) => sentences.join(' ')).join('\n\n');
  };

  return (
    <>
      <Banner
        tone="warning"
        className="mb-2"
        data-testid="leftover-database-banner"
        icon={<DatabaseIcon />}
        heading={t(copy ? SAVED_HEADINGS[copy.content] : 'legacyDatabase.heading')}
        onDismiss={() => {
          dismissLeftover(leftover);
          setNotice(null);
        }}
        dismissLabel={t('legacyDatabase.dismiss')}
        dismissTestId="leftover-database-dismiss"
        dismissTooltip={t('legacyDatabase.dismissTooltip')}
        action={
          <div className="flex flex-wrap justify-end gap-2">
            <Button
              size="sm"
              variant="outline"
              data-testid="leftover-database-save"
              disabled={busy !== null}
              onClick={() => void save()}
            >
              {t(
                busy === 'save'
                  ? 'legacyDatabase.saving'
                  : copy
                    ? 'legacyDatabase.saveAgain'
                    : 'legacyDatabase.save',
              )}
            </Button>
            {isDeletable && (
              <Button
                size="sm"
                variant="outline"
                data-testid="leftover-database-delete"
                disabled={busy !== null}
                onClick={() => setIsAsking(true)}
              >
                {t(busy === 'delete' ? 'legacyDatabase.deleting' : 'legacyDatabase.delete')}
              </Button>
            )}
          </div>
        }
      >
        <Markdown className="text-inherit" content={copy ? describe(copy) : t('legacyDatabase.body')} />
        {error && (
          <p role="alert" className="mt-2 text-destructive">
            {error}
          </p>
        )}
      </Banner>
      {copy && isDeletable && (
        <Modal open={isAsking} onClose={() => setIsAsking(false)} title={t('legacyDatabase.confirmTitle')}>
          <div className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              {t('legacyDatabase.confirmBody', { vars: { filename: copy.saver.filename } })}
            </p>
            <div className="flex flex-wrap justify-end gap-2">
              <Button variant="ghost" data-testid="leftover-database-keep" onClick={() => setIsAsking(false)}>
                {t('legacyDatabase.confirmCancel')}
              </Button>
              <Button
                variant="destructive"
                data-testid="leftover-database-confirm"
                onClick={() => void remove(copy)}
              >
                {t('legacyDatabase.delete')}
              </Button>
            </div>
          </div>
        </Modal>
      )}
      {confirmSavedDialog}
    </>
  );
}

/** Nothing about the open database depends on the answer, and the next start looks again. */
const lookForLeftover = (): Promise<Notice | null> =>
  findLeftoverToReport().then(
    (leftover) => leftover && { leftover, copy: null },
    (cause: unknown) => {
      console.warn('[itemgubbins] could not look for an old database', cause);
      return null;
    },
  );
