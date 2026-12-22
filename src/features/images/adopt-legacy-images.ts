/**
 * Moving the full-resolution photos out of the directory that the app shared with its former build.
 *
 * Before the rename from Gubbins, the photos were in `images`. An old copy of the app can still be
 * opened after the database moved to this build. It then starts with a new and empty database, and
 * its automatic sweep deletes every file in `images` that its own database does not mention: all of
 * them. So this build keeps its photos in another directory, and takes the old ones with it.
 *
 * The path stored for each photo does not change. Only its last part, the file name, is ever used.
 */
import { hasUnadoptedDatabase } from '@/db/db-storage';
import { FORMER_KEY_PREFIX } from '@/lib/former-name';
import { findFile, isNotFound, moveFile, removeFile } from '@/lib/opfs-move';
import { LAST_ORPHAN_SWEEP_KEY } from '@/lib/storage-keys';
import {
  IMAGES_DIRECTORY,
  LEGACY_IMAGES_DIRECTORY,
  isFormerPhoto,
  isNoPhoto,
  readFormerPhotos,
  recordFormerPhotos,
  type FormerPhotos,
} from './image-directories';

/**
 * Move every photo out of the directory that is shared with the former build, record that, and return
 * the ones that are still there. The app must hold the tab lock.
 *
 * A photo that cannot be moved stays where it is, to be tried again. It is not a reason to refuse to
 * start, and `opfs-images.ts` finds it in either place.
 *
 * Call this before the database is adopted. The record must be there from the moment that the database
 * is this build's: from then on, whatever an old copy of the app adds to that directory is its own. While
 * the database is still the old build's, the record means nothing, and every photo is to be moved.
 */
export async function adoptLegacyImages(): Promise<FormerPhotos> {
  let left: FormerPhotos = 'all';
  try {
    // A record from an earlier start that stopped before the database moved does not count.
    const former = (await hasUnadoptedDatabase().catch(() => false)) ? 'all' : readFormerPhotos();
    if (isNoPhoto(former)) return former;
    left = await moveImages(LEGACY_IMAGES_DIRECTORY, IMAGES_DIRECTORY, (name) => isFormerPhoto(former, name));
    recordFormerPhotos(left);
  } catch (error) {
    // The directory cannot even be listed. Nothing is recorded, so all of it is tried again.
    console.warn('[itemgubbins] could not read the former image directory', error);
  }
  return left;
}

/** The time of its last sweep, as the build from before the rename keeps it. */
const FORMER_SWEEP_KEY = LAST_ORPHAN_SWEEP_KEY.replace(/^itemgubbins:/, FORMER_KEY_PREFIX);

/** Later than any clock. The old build counts from it, so its next automatic sweep is never due. */
const NEVER_SWEEP = String(Number.MAX_SAFE_INTEGER);

/**
 * Finish {@link adoptLegacyImages}, given what it returned. Call this only once the database has opened,
 * and after `completeStorageAdoption`, which makes room in a full `localStorage` and removes the old keys.
 *
 * An old copy of the app deletes each photo in its directory that its own, new database does not name.
 * While one of ours is still there, this holds back the sweep that it starts by itself. What a user
 * deletes by hand in the old app cannot be held back.
 */
export function completeImageAdoption(left: FormerPhotos): void {
  if (left !== 'all') recordFormerPhotos(left);
  try {
    if (!isNoPhoto(left)) localStorage.setItem(FORMER_SWEEP_KEY, NEVER_SWEEP);
    else if (localStorage.getItem(FORMER_SWEEP_KEY) === NEVER_SWEEP) {
      localStorage.removeItem(FORMER_SWEEP_KEY);
    }
  } catch {
    // Site data is blocked or full. The next attempt to move the photos comes here again.
  }
}

/**
 * Give every photo back to the former build. Call this when the database stays with it, whichever start
 * moved the photos: without a database here, each photo here belongs to the one that is still there.
 */
export async function returnLegacyImages(): Promise<void> {
  recordFormerPhotos('all');
  try {
    await moveImages(IMAGES_DIRECTORY, LEGACY_IMAGES_DIRECTORY, () => true);
  } catch (error) {
    console.warn('[itemgubbins] could not give the photos back to the former build', error);
  }
}

/** Move the photos that `includes` names, and return the names of those that did not move. */
async function moveImages(
  from: string,
  to: string,
  includes: (name: string) => boolean,
): Promise<ReadonlySet<string>> {
  const root = await navigator.storage.getDirectory();
  let source: FileSystemDirectoryHandle;
  try {
    source = await root.getDirectoryHandle(from);
  } catch (error) {
    if (isNotFound(error)) return new Set();
    throw error;
  }

  // Listed first, because moving a file changes the directory that is being listed.
  const names: string[] = [];
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  const entries = (source as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [name, handle] of entries) if (handle.kind === 'file' && includes(name)) names.push(name);

  const notMoved = new Set<string>();
  if (names.length > 0) {
    const target = await root.getDirectoryHandle(to, { create: true });
    for (const name of names) {
      // One photo that fails must not stop the others.
      try {
        await moveImage(source, target, name);
      } catch (error) {
        console.warn(`[itemgubbins] could not move the photo ${name}`, error);
        notMoved.add(name);
      }
    }
  }
  // Not recursive, so it goes only if it is empty.
  await root.removeEntry(from).catch(() => {});
  return notMoved;
}

/**
 * Move one photo, unless the destination has it already.
 *
 * It has when a move by copy stopped before the original was removed, or when a backup was restored
 * since. A file there is always whole, or else empty, which is what a copy that was cut off leaves.
 */
async function moveImage(
  source: FileSystemDirectoryHandle,
  target: FileSystemDirectoryHandle,
  name: string,
): Promise<void> {
  const present = await (await findFile(target, name))?.getFile();
  if (present && present.size > 0) return await removeFile(source, name);
  await moveFile({ directory: source, name }, { directory: target, name });
}
