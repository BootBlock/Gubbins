import { useEffect, useState } from 'react';
import { Banner, Button, Markdown, useToast } from '@/components/foundry';
import { CheckIcon, DatabaseIcon } from '@/components/icons';
import { useConfirmSaved } from '@/components/useConfirmSaved';
import type { LeftoverDatabase } from '@/db/rpc/protocol';
import { BACKUP_FILE_KIND, backupFilename } from '@/features/backup/build-backup';
import { useT } from '@/features/i18n';
import { usePermission } from '@/features/users/usePermission';
import { mayDestroyOriginal, prepareSave } from '@/lib/save-file';
import {
  deleteLeftover,
  dismissLeftover,
  findLeftoverToReport,
  saveLeftover,
  type SavedLeftover,
} from './leftover-database';

/**
 * Tells the user that an old copy of the app keeps a database that is not in this inventory.
 *
 * It offers a copy, as a backup that can be merged into this inventory. Only when a complete copy is made does
 * it offer to delete the old database. A browser that cannot confirm a save has the user confirm it first
 * (`lib/save-file.ts`).
 */
export function LeftoverDatabaseBanner() {
  const t = useT();
  const { show } = useToast();
  const { confirmSaved, confirmSavedDialog } = useConfirmSaved();
  const mayCopy = usePermission('backup:read');
  const mayDelete = usePermission('storage:write');
  const [found, setFound] = useState<LeftoverDatabase | null>(null);
  const [copy, setCopy] = useState<SavedLeftover | null>(null);
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!mayCopy) return;
    let cancelled = false;
    void lookForLeftover().then((leftover) => {
      if (!cancelled) setFound(leftover);
    });
    return () => {
      cancelled = true;
    };
  }, [mayCopy]);

  if (!mayCopy || !found) return null;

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

  const save = (leftover: LeftoverDatabase) =>
    run('save', t('legacyDatabase.saveFailed'), async () => {
      // First, while the click still lets the browser ask where the file goes.
      const saver = await prepareSave(backupFilename('gubbins-old-database'), BACKUP_FILE_KIND);
      if (saver) setCopy(await saveLeftover(leftover, saver));
    });

  const remove = (leftover: LeftoverDatabase, saved: SavedLeftover) =>
    run('delete', t('legacyDatabase.deleteFailed'), async () => {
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
      setFound(await lookForLeftover());
      setCopy(null);
    });

  return (
    <>
      <Banner
        tone="warning"
        className="mb-2"
        data-testid="leftover-database-banner"
        icon={<DatabaseIcon />}
        heading={
          !copy
            ? t('legacyDatabase.heading')
            : copy.complete
              ? t('legacyDatabase.savedHeading')
              : t('legacyDatabase.savedIncompleteHeading')
        }
        onDismiss={() => {
          dismissLeftover(found);
          setFound(null);
        }}
        dismissLabel={t('legacyDatabase.dismiss')}
        dismissTestId="leftover-database-dismiss"
        dismissTooltip={t('legacyDatabase.dismissTooltip')}
        action={
          !copy ? (
            <Button
              size="sm"
              variant="outline"
              data-testid="leftover-database-save"
              disabled={busy !== null}
              onClick={() => void save(found)}
            >
              {busy === 'save' ? t('legacyDatabase.saving') : t('legacyDatabase.save')}
            </Button>
          ) : (
            copy.complete &&
            mayDelete && (
              <Button
                size="sm"
                variant="outline"
                data-testid="leftover-database-delete"
                disabled={busy !== null}
                onClick={() => void remove(found, copy)}
              >
                {busy === 'delete' ? t('legacyDatabase.deleting') : t('legacyDatabase.delete')}
              </Button>
            )
          )
        }
      >
        <Markdown
          className="text-inherit"
          content={
            !copy
              ? t('legacyDatabase.body')
              : t(copy.complete ? 'legacyDatabase.savedBody' : 'legacyDatabase.savedIncompleteBody', {
                  vars: { filename: copy.saver.filename },
                })
          }
        />
        {error && (
          <p role="alert" className="mt-2 text-destructive">
            {error}
          </p>
        )}
      </Banner>
      {confirmSavedDialog}
    </>
  );
}

/** Nothing about the open database depends on the answer, and the next start looks again. */
const lookForLeftover = () =>
  findLeftoverToReport().catch((cause: unknown) => {
    console.warn('[itemgubbins] could not look for an old database', cause);
    return null;
  });
