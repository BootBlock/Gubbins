/**
 * What the user can do about a database that an old copy of the app keeps beside this build's own: be told,
 * save a copy, and delete it. See `db/worker/leftover-database.ts` for how one comes to be there.
 */
import { getDatabaseDriver } from '@/db/client';
import { LEGACY_DB_BASENAME, locateFormerDatabaseIn } from '@/db/db-storage';
import type { LeftoverCopy, LeftoverDatabase, LeftoverDeletion } from '@/db/rpc/protocol';
import { DEFAULT_BACKUP_SELECTION, IMAGES_PREFIX, filterSnapshot } from '@/features/backup/backup-format';
import { UNKNOWN_BASELINE_REVISION, zipBackup } from '@/features/backup/build-backup';
import { zipInVaultWorker } from '@/features/export/zip-in-worker';
import { imageFilenameOf } from '@/features/images/image-directories';
import {
  deleteLeftoverPhotos,
  readLeftoverPhotos,
  type LeftoverPhotos,
} from '@/features/images/leftover-photos';
import type { SyncSnapshot } from '@/features/sync/types';
import { isProtectedRole } from '@/features/sync/unique-keys';
import { assertPermissions } from '@/features/users/assert-permission';
import { currentAuthority } from '@/features/users/current-authority';
import { LEFTOVER_CONTENT_KEY, LEFTOVER_DISMISSED_KEY, LEFTOVER_PHOTOS_KEY } from '@/lib/former-name';
import type { FileSaver, SaveOutcome } from '@/lib/save-file';

/**
 * How much of the database a copy has. `partial` means that some data or a photo is not in it. `stored` means
 * that the database could not be read, so the file has it as it was, and is no backup. Only a `complete` one
 * is a reason to delete the original.
 */
export type LeftoverContent = 'complete' | 'partial' | 'stored';

/** A copy that was given to the browser to save, and what it was made from. */
export interface SavedLeftover {
  readonly saver: FileSaver;
  readonly outcome: SaveOutcome;
  readonly content: LeftoverContent;
  readonly digest: string;
  /** The names of the photos in it. */
  readonly photos: readonly string[];
  /** How many photos it cannot have, because the old app had no file for them. */
  readonly missingPhotos: number;
}

/** The database to tell the user about, or `null` when there is nothing to say. */
export async function findLeftoverToReport(): Promise<LeftoverDatabase | null> {
  await finishPhotoDeletion();
  const found = await getDatabaseDriver().findLeftoverDatabases({
    ignored: readList(LEFTOVER_DISMISSED_KEY),
    withContent: readList(LEFTOVER_CONTENT_KEY),
  });
  // Both answers are remembered, so that no start has to read all of the database again to have them.
  for (const leftover of found) {
    rememberFor(leftover.hasContent ? LEFTOVER_CONTENT_KEY : LEFTOVER_DISMISSED_KEY, leftover);
  }
  return found.find((leftover) => leftover.hasContent) ?? null;
}

/** Say no more about this database until it changes. */
export function dismissLeftover(leftover: LeftoverDatabase): void {
  rememberFor(LEFTOVER_DISMISSED_KEY, leftover);
}

/** Add a database to a list, in place of the earlier one of the same store. */
function rememberFor(key: string, { store, fingerprint }: LeftoverDatabase): void {
  writeList(key, [...readList(key).filter((entry) => !entry.startsWith(`${store}:`)), fingerprint]);
}

function readList(key: string): string[] {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(key) ?? '[]');
    return Array.isArray(list) ? list.filter((entry) => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

function writeList(key: string, list: readonly string[]): void {
  try {
    if (list.length === 0) localStorage.removeItem(key);
    else localStorage.setItem(key, JSON.stringify(list));
  } catch {
    // Site data is full or blocked. Then the next start asks again, or some photos keep their room.
  }
}

/** Save the database, and the photos of the old app, as a backup that can be merged into this inventory. */
export async function saveLeftover({ store }: LeftoverDatabase, saver: FileSaver): Promise<SavedLeftover> {
  assertPermissions(currentAuthority(), ['backup:read']);
  const copy = await getDatabaseDriver().copyLeftoverDatabase(store);
  if (!copy) throw new Error('The old database is no longer there.');
  const images = await readLeftoverPhotos(copy.snapshot ? photosNamedIn(copy.snapshot) : new Set());
  const blob = copy.snapshot ? await zipContent(copy, copy.snapshot, images) : await zipStored(copy, images);
  return {
    saver,
    outcome: await saver.save(blob),
    content: !copy.snapshot ? 'stored' : copy.complete && images.complete ? 'complete' : 'partial',
    digest: copy.digest,
    photos: images.photos.map(({ name }) => name),
    missingPhotos: images.missing,
  };
}

async function zipContent(
  { bytes, baselineRevision }: LeftoverCopy,
  snapshot: SyncSnapshot,
  { photos }: LeftoverPhotos,
): Promise<Blob> {
  const { tables, ...rest } = snapshot;
  const { blob } = await zipBackup({
    // Its settings would replace the ones that the user has here.
    snapshot: filterSnapshot(
      // So would the built-in roles. Every database has them, with a time that says nothing about the user.
      {
        ...rest,
        tables: { ...tables, roles: (tables.roles ?? []).filter((role) => !isProtectedRole(role)) },
      },
      {
        includeHistory: true,
        includeRemovedItems: true,
        includeSettings: false,
        settingGroups: DEFAULT_BACKUP_SELECTION.settingGroups,
      },
    ),
    sqlite: bytes,
    images: photos,
    settings: null,
    baselineRevision: baselineRevision ?? UNKNOWN_BASELINE_REVISION,
    origin: 'leftover',
  });
  return blob;
}

/** The files as they are stored, for a database that cannot be read. This is no backup, and does not say so. */
async function zipStored({ bytes, journal }: LeftoverCopy, { photos }: LeftoverPhotos): Promise<Blob> {
  const zip = await zipInVaultWorker(
    {},
    {
      [LEGACY_DB_BASENAME]: bytes,
      ...(journal ? { [`${LEGACY_DB_BASENAME}-journal`]: journal } : {}),
      ...Object.fromEntries(photos.map((photo) => [`${IMAGES_PREFIX}${photo.name}`, photo.bytes])),
    },
  );
  return new Blob([zip as BlobPart], { type: 'application/zip' });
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
  if (copy.content !== 'complete') throw new Error('The copy is not complete, so the original stays.');
  // First, so that the next start can finish the work when this tab is closed after the database has gone.
  const earlier = readList(LEFTOVER_PHOTOS_KEY);
  writeList(LEFTOVER_PHOTOS_KEY, [...new Set([...earlier, ...copy.photos])]);
  const result = await getDatabaseDriver().deleteLeftoverDatabase(store, copy.digest);
  if (result === 'changed') writeList(LEFTOVER_PHOTOS_KEY, earlier);
  else await finishPhotoDeletion();
  return result;
}

/**
 * Delete the photos that went into a copy whose database was then deleted. They wait while another old
 * database can name them, and one that cannot be deleted now is tried again at the next start.
 */
async function finishPhotoDeletion(): Promise<void> {
  const names = readList(LEFTOVER_PHOTOS_KEY);
  if (names.length === 0) return;
  try {
    if (await mayDatabaseNamePhotos()) return;
    writeList(LEFTOVER_PHOTOS_KEY, await deleteLeftoverPhotos(names));
  } catch (error) {
    // The database is gone, so a photo that stays only takes up room.
    console.warn('[itemgubbins] could not delete the photos of the old app', error);
  }
}

/** False only when each old database that is there was read, and nobody put anything in it. */
async function mayDatabaseNamePhotos(): Promise<boolean> {
  const stores = (['opfs', 'sahpool'] as const).map((store) =>
    locateFormerDatabaseIn(store).then(
      (located) => (located ? store : null),
      () => store,
    ),
  );
  const present = (await Promise.all(stores)).filter((store) => store !== null);
  if (present.length === 0) return false;
  // One that the user does not want to be told about names photos too, so none is left out.
  const found = await getDatabaseDriver().findLeftoverDatabases({
    ignored: [],
    withContent: readList(LEFTOVER_CONTENT_KEY),
  });
  return !present.every((store) => found.some((other) => other.store === store && !other.hasContent));
}
