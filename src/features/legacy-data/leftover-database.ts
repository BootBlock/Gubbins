/**
 * What the user can do about a database that an old copy of the app keeps beside this build's own: be told,
 * save a copy, and delete it. See `db/worker/leftover-database.ts` for how one comes to be there.
 */
import { getDatabaseDriver } from '@/db/client';
import type { LeftoverDatabase, LeftoverDeletion } from '@/db/rpc/protocol';
import { DEFAULT_BACKUP_SELECTION, filterSnapshot } from '@/features/backup/backup-format';
import { UNKNOWN_BASELINE_REVISION, zipBackup } from '@/features/backup/build-backup';
import { isFormerDatabasePresent } from '@/features/images/adopt-legacy-images';
import { imageFilenameOf } from '@/features/images/image-directories';
import { deleteLeftoverPhotos, readLeftoverPhotos } from '@/features/images/leftover-photos';
import type { SyncSnapshot } from '@/features/sync/types';
import { assertPermissions } from '@/features/users/assert-permission';
import { currentAuthority } from '@/features/users/current-authority';
import { LEFTOVER_DISMISSED_KEY } from '@/lib/former-name';
import type { FileSaver, SaveOutcome } from '@/lib/save-file';

/** A copy that was given to the browser to save, and what it was made from. */
export interface SavedLeftover {
  readonly saver: FileSaver;
  readonly outcome: SaveOutcome;
  /** False when some data or a photo is not in it. The original must then stay. */
  readonly complete: boolean;
  readonly digest: string;
  /** The names of the photos in it. */
  readonly photos: readonly string[];
}

/** The database to tell the user about, or `null` when there is nothing to say. */
export async function findLeftoverToReport(): Promise<LeftoverDatabase | null> {
  const found = await getDatabaseDriver().findLeftoverDatabases(dismissed());
  // An old copy that was opened and not used. It is remembered, so that no start has to read it again.
  for (const leftover of found) if (!leftover.hasContent) dismissLeftover(leftover);
  return found.find((leftover) => leftover.hasContent) ?? null;
}

/** Say no more about this database until it changes. */
export function dismissLeftover({ store, fingerprint }: LeftoverDatabase): void {
  try {
    const others = dismissed().filter((entry) => !entry.startsWith(`${store}:`));
    localStorage.setItem(LEFTOVER_DISMISSED_KEY, [...others, fingerprint].join('|'));
  } catch {
    // Site data is full or blocked, so the notice comes again. Nothing is lost.
  }
}

function dismissed(): string[] {
  try {
    return localStorage.getItem(LEFTOVER_DISMISSED_KEY)?.split('|') ?? [];
  } catch {
    return [];
  }
}

/** Save the database, and the photos of the old app, as a backup that can be merged into this inventory. */
export async function saveLeftover({ store }: LeftoverDatabase, saver: FileSaver): Promise<SavedLeftover> {
  assertPermissions(currentAuthority(), ['backup:read']);
  const copy = await getDatabaseDriver().copyLeftoverDatabase(store);
  if (!copy) throw new Error('The old database is no longer there.');
  const { photos, complete } = await readLeftoverPhotos(photosNamedIn(copy.snapshot));
  const { blob } = await zipBackup({
    // Its settings would replace the ones that the user has here.
    snapshot: filterSnapshot(copy.snapshot, {
      includeHistory: true,
      includeRemovedItems: true,
      includeSettings: false,
      settingGroups: DEFAULT_BACKUP_SELECTION.settingGroups,
    }),
    sqlite: copy.bytes,
    images: photos,
    settings: null,
    baselineRevision: copy.baselineRevision ?? UNKNOWN_BASELINE_REVISION,
  });
  return {
    saver,
    outcome: await saver.save(blob),
    complete: complete && copy.complete,
    digest: copy.digest,
    photos: photos.map(({ name }) => name),
  };
}

/** The file names of the photos that a snapshot refers to. */
function photosNamedIn({ tables }: SyncSnapshot): ReadonlySet<string> {
  const rows = [...(tables.item_images ?? []), ...(tables.location_photos ?? [])];
  return new Set(rows.flatMap((row) => imageFilenameOf(String(row.full_res_opfs_path ?? '')) ?? []));
}

/**
 * Delete the database that `copy` was made from, and the photos in that copy. The caller has established that
 * the user has the file. `'changed'` means that the old app was used since, and that nothing was deleted.
 */
export async function deleteLeftover(
  { store }: LeftoverDatabase,
  copy: SavedLeftover,
): Promise<LeftoverDeletion> {
  assertPermissions(currentAuthority(), ['storage:write']);
  if (!copy.complete) throw new Error('The copy is not complete, so the original stays.');
  const result = await getDatabaseDriver().deleteLeftoverDatabase(store, copy.digest);
  if (result === 'deleted' && !(await isFormerDatabasePresent())) {
    // The database is gone, so a photo that stays only takes up room.
    await deleteLeftoverPhotos(copy.photos).catch((error: unknown) => {
      console.warn('[itemgubbins] could not delete the photos of the old app', error);
    });
  }
  return result;
}
