/**
 * Adoption of a database stored under the app's former name, Gubbins.
 *
 * The app was renamed to itemGubbins, and its database file with it. Both names are served from
 * the same origin, so an existing user's inventory is still in this browser under the old name.
 * Without this step they would open the renamed app and find it empty.
 *
 * `worker/sqlite-bootstrap.ts` adopts the database as part of opening it, so nothing can open an
 * empty database beside one that has not moved yet. A plain OPFS file is renamed here. One in the
 * `opfs-sahpool` fallback can only be reached through its VFS, so the bootstrap copies it.
 *
 * The settings in `localStorage` are adopted earlier, by `public/adopt-gubbins-storage.js`.
 */
import { DB_BASENAME, DB_SIDECAR_SUFFIXES, LEGACY_DB_BASENAME, readRootFile } from './db-storage';

/** The Web Lock a tab still running the old build holds while it has the database open. */
const LEGACY_DB_TAB_LOCK = 'gubbins:db-tab';

/** A file handle that can be renamed in place. Not yet in lib.dom, nor in every browser. */
interface MovableFileHandle extends FileSystemFileHandle {
  move?(name: string): Promise<void>;
}

/**
 * A tab still running the old build with its database open, or `null` when there is none.
 * `whenReleased` settles once that tab goes away.
 *
 * The rename changed the lock's name too, so the ordinary single-tab guard cannot see such a tab.
 */
export async function findLegacyTab(): Promise<{ readonly whenReleased: Promise<void> } | null> {
  const locks = navigator.locks;
  if (!locks?.query) return null;
  const { held = [] } = await locks.query();
  if (!held.some((lock) => lock.name === LEGACY_DB_TAB_LOCK)) return null;
  return { whenReleased: locks.request(LEGACY_DB_TAB_LOCK, () => undefined).then(() => undefined) };
}

/**
 * Rename the old database file, and its journal, to the names this build opens.
 *
 * Does nothing when there is no old database, or when this build already has one: the database
 * in use is never replaced. The journal moves *before* the database, because the database file is
 * what marks the work as still to do. An interruption between the two therefore resumes on the
 * next boot, instead of leaving a database without the journal that repairs it.
 *
 * The app must hold the tab lock, and this must run before the database is opened.
 */
export async function adoptLegacyDatabaseFile(): Promise<void> {
  const legacy = await readRootFile(LEGACY_DB_BASENAME);
  if (!legacy || legacy.size === 0) return;
  const current = await readRootFile(DB_BASENAME);
  if (current && current.size > 0) return;

  const root = await navigator.storage.getDirectory();
  for (const suffix of [...DB_SIDECAR_SUFFIXES, '']) {
    await renameEntry(root, `${LEGACY_DB_BASENAME}${suffix}`, `${DB_BASENAME}${suffix}`);
  }
}

/** Rename one OPFS file, replacing any file of the new name. A missing source is not an error. */
async function renameEntry(root: FileSystemDirectoryHandle, from: string, to: string): Promise<void> {
  let source: MovableFileHandle;
  try {
    source = await root.getFileHandle(from);
  } catch (error) {
    if (error instanceof DOMException && error.name === 'NotFoundError') return;
    throw error;
  }

  if (typeof source.move === 'function') {
    await source.move(to);
    return;
  }

  // No rename in this browser: copy, and remove the original only once the copy has committed.
  // `createWritable` stages its bytes, so an interrupted copy never appears under the new name.
  const target = await root.getFileHandle(to, { create: true });
  const writable = await target.createWritable();
  try {
    await writable.write(await source.getFile());
    await writable.close();
  } catch (error) {
    await writable.abort?.().catch(() => {});
    throw error;
  }
  await root.removeEntry(from);
}
