/**
 * Adoption of a database stored under the app's former name, Gubbins.
 *
 * The app was renamed to itemGubbins, and its database file with it. Both names are served from
 * the same origin, so an existing user's inventory is still in this browser under the old name.
 * Without this step they would open the renamed app and find it empty.
 *
 * `worker/sqlite-bootstrap.ts` adopts the database as part of opening it, so nothing can open an
 * empty database beside one that has not moved yet. A plain OPFS file is renamed here. One in the
 * `opfs-sahpool` fallback is stored in another form, so the bootstrap copies it.
 *
 * The settings in `localStorage` are adopted earlier, by `public/adopt-gubbins-storage.js`, and the
 * photos by `features/images/adopt-legacy-images.ts`. The tab lock (see `tab-lock.ts`) keeps every
 * tab of the old build out of the database while this happens, and afterwards.
 */
import { findFile, moveFile, removeFile } from '@/lib/opfs-move';
import {
  DB_BASENAME,
  DB_SIDECAR_SUFFIXES,
  LEGACY_DB_BASENAME,
  locateDatabase,
  locateFormerDatabase,
  type DatabaseLocation,
} from './db-storage';

/**
 * Everything that a start does with the plain files before it opens the database, for `found`, the one in
 * use. It finishes an adoption that was cut off, or makes one.
 */
export async function settlePlainDatabase(found: DatabaseLocation | null): Promise<void> {
  if (found) await removeAdoptedOriginal(found);
  await adoptLegacyDatabaseFile(found);
}

/**
 * Rename the old database file, and its journal, to the names this build opens.
 *
 * Does nothing unless `found`, the database in use, is an old one in this store. So the caller must have
 * located it, and the database of this build is never replaced.
 *
 * The database file under the old name is what marks the work as still to do, so it moves last. Until
 * then its journal is **copied**, not moved. An interruption therefore leaves the old build with both,
 * and it may be used again before the next attempt. So each attempt starts by making the journals
 * under the new name match the old ones, because a stale one would be played back over newer data.
 *
 * The app must hold the tab lock, and this must run before the database is opened. It needs a worker,
 * because sync access handles exist only there.
 */
export async function adoptLegacyDatabaseFile(found: DatabaseLocation | null): Promise<void> {
  if (!isFileToAdopt(found)) return;

  const root = await navigator.storage.getDirectory();
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    await copySidecar(root, `${LEGACY_DB_BASENAME}${suffix}`, `${DB_BASENAME}${suffix}`);
  }
  try {
    await moveFile({ directory: root, name: LEGACY_DB_BASENAME }, { directory: root, name: DB_BASENAME });
  } catch (error) {
    // The database stayed with the old build, so its journals here belong to nothing.
    if (await locateDatabase().then(isFileToAdopt, () => false)) {
      for (const suffix of DB_SIDECAR_SUFFIXES) {
        await removeFile(root, `${DB_BASENAME}${suffix}`).catch(() => {});
      }
    }
    throw error;
  }

  for (const suffix of DB_SIDECAR_SUFFIXES) {
    // The database is safely moved. An old journal with no database beside it does no harm.
    await removeFile(root, `${LEGACY_DB_BASENAME}${suffix}`).catch(() => {});
  }
}

/** True when the database in use is an old file. */
const isFileToAdopt = (found: DatabaseLocation | null): boolean =>
  found?.build === 'former' && found.store === 'opfs';

/**
 * Remove the old file when it is only the original of `current`. An adoption by copy leaves it when the tab
 * is closed before the last step. An old copy of the app would open it, and what is typed there would never
 * come here. So this runs before the copy is used, and throws when the original cannot be removed.
 *
 * Any other old file is a database of its own, and stays.
 */
export async function removeAdoptedOriginal(current: DatabaseLocation): Promise<void> {
  if (current.build !== 'current' || current.store !== 'opfs') return;
  try {
    const former = await locateFormerDatabase();
    if (former?.store !== 'opfs') return;
    const [ours, theirs] = await Promise.all([current.read(), former.read()]);
    if (!(await isSameContent(ours.file, theirs.file))) return;
    if (!(await isSameContent(ours.journal, theirs.journal))) return;
  } catch (error) {
    console.warn('[itemgubbins] could not compare the former database with this one', error);
    return;
  }
  const root = await navigator.storage.getDirectory();
  // The database first. Its journal beside it would still be needed, and alone it does no harm.
  await removeFile(root, LEGACY_DB_BASENAME);
  for (const suffix of DB_SIDECAR_SUFFIXES) {
    await removeFile(root, `${LEGACY_DB_BASENAME}${suffix}`).catch(() => {});
  }
}

/** How much of two files is compared at a time. */
const COMPARED_BYTES = 4 * 1024 * 1024;

async function isSameContent(a: Blob | null, b: Blob | null): Promise<boolean> {
  if (!a || !b) return a === b;
  if (a.size !== b.size) return false;
  for (let at = 0; at < a.size; at += COMPARED_BYTES) {
    const part = async (file: Blob) =>
      new Uint8Array(await file.slice(at, at + COMPARED_BYTES).arrayBuffer());
    const [left, right] = await Promise.all([part(a), part(b)]);
    if (!left.every((byte, index) => byte === right[index])) return false;
  }
  return true;
}

/**
 * Throw if {@link adoptLegacyDatabaseFile} has a file to move and something else has it open, which is
 * what makes a move fail. Changes nothing, and needs a worker for the same reason.
 */
export async function checkLegacyDatabaseFile(found: DatabaseLocation | null): Promise<void> {
  if (!isFileToAdopt(found)) return;
  const root = await navigator.storage.getDirectory();
  for (const suffix of ['', ...DB_SIDECAR_SUFFIXES]) {
    const file = await findFile(root, `${LEGACY_DB_BASENAME}${suffix}`);
    // The browser gives this handle only while nothing else holds the file.
    (await file?.createSyncAccessHandle())?.close();
  }
}

/** Make `to` an exact copy of `from`, or make sure that it does not exist when `from` does not. */
async function copySidecar(root: FileSystemDirectoryHandle, from: string, to: string): Promise<void> {
  await removeFile(root, to);
  const source = await findFile(root, from);
  if (!source) return;
  const bytes = new Uint8Array(await (await source.getFile()).arrayBuffer());

  // Not `createWritable`, which Safari did not have until long after it could open this database.
  const target = await root.getFileHandle(to, { create: true });
  const access = await target.createSyncAccessHandle();
  try {
    if (access.write(bytes, { at: 0 }) !== bytes.byteLength) {
      throw new Error(`Could not copy ${from}: the device may be full.`);
    }
    access.flush();
  } finally {
    access.close();
  }
}
