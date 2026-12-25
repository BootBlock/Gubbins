/**
 * SQLite WASM bootstrap (spec §2.2.1, §2.2.1a, §1.2).
 *
 * Instantiates the official @sqlite.org/sqlite-wasm module, opens the database on an
 * **OPFS-backed VFS** (never IndexedDB/:memory: in production), enables foreign-key
 * enforcement, and performs a hard runtime probe that FTS5 is compiled in. Any missing
 * prerequisite throws a typed DbError so the worker can report it cleanly rather than
 * silently degrading.
 *
 * Two VFSes, one rule (issue #255). The primary `opfs` VFS needs a cross-origin-isolated
 * context and, on WebKit, Safari 17+ — so on iOS 16, or anywhere the service-worker-injected
 * COOP/COEP headers do not survive, sqlite-wasm never registers it and the boot used to fail
 * outright. The `opfs-sahpool` VFS needs neither, and its single-connection constraint already
 * matches the single-writer design the tab lock enforces (§2.2.7), so it is opened instead.
 * *Which* one is used is decided by `locateDatabase` from what is already on disk (see
 * db-storage.ts) — preferring one over an existing database in the other would present an
 * empty app beside data that is still there.
 *
 * Runs exclusively inside the database Web Worker (§2.2.2).
 */
import sqlite3InitModule, {
  type Database,
  type OpfsDatabase,
  type SAHPoolUtil,
  type Sqlite3Static,
} from '@sqlite.org/sqlite-wasm';
import { DbError } from '../errors';
import { DB_FILENAME } from '../db-file';
import { isSameDatabase } from '../sqlite-header';
import { checkLegacyDatabaseFile, settlePlainDatabase } from '../legacy-database';
import {
  DB_SIDECAR_SUFFIXES,
  OPFS_VFS,
  RESTORED_FILENAME,
  SAHPOOL_DIRECTORY,
  deleteLegacySahPoolStore,
  hasSahPoolStore,
  locateFormerDatabase,
  FORMER_POOL_FILENAME,
  LEGACY_SAHPOOL_DIRECTORY,
  assertDatabaseBytes,
  finishPlainRestore,
  isDatabaseFile,
  locateDatabase,
  withRestoreLock,
  type DatabaseBuild,
  type DatabaseLocation,
  type StartPlan,
} from '../db-storage';
import { applyJournal, openMemoryDatabase, withMemoryDatabase } from './memory-database';
import { namesPhotoOfThisBuild } from './former-photos';
import { installSahPool, openSahPoolDatabase, releaseSahPool } from './sah-pool';
import {
  PoolUnreadableError,
  addPoolFile,
  clearDuplicateSlots,
  clearPoolMarks,
  deletePoolFile,
  ensurePoolSlots,
  hasPoolSlots,
  markPoolFile,
  nameLostDatabase,
  nameMarkedFile,
  readPoolFiles,
  removePoolFile,
  renamePoolFile,
} from '../sahpool-files';
import type { DbDiagnostics, StoredDatabase } from '../rpc/protocol';

export interface BootstrapResult {
  readonly sqlite3: Sqlite3Static;
  readonly db: Database;
  readonly sqliteVersion: string;
  readonly fts5Available: boolean;
  readonly vfs: string;
  readonly filename: string;
}

/**
 * The SQLite WASM module, instantiated at most once per worker.
 *
 * Separated from {@link bootstrapDatabase} because verifying a *candidate* database
 * (issue #198) needs the library but must never open — or require — the live OPFS one:
 * Safe Mode is precisely where that open is what failed.
 */
let modulePromise: Promise<Sqlite3Static> | null = null;

/** Instantiate (once) and return the SQLite WASM module. */
export function loadSqlite3(): Promise<Sqlite3Static> {
  modulePromise ??= sqlite3InitModule();
  return modulePromise;
}

/** The SAHPool VFS, installed at most once per worker. */
let poolPromise: Promise<SAHPoolUtil> | null = null;

/** True when the pool had a database that was not empty, directly before this worker opened it. */
let poolHadDatabase = false;

/**
 * Install (once) and return the SAHPool VFS.
 *
 * Also the only way to reach the database *file* under that VFS: the pool stores its files
 * under opaque names it maps internally, so this handle — not an OPFS directory listing — is
 * what reads, replaces or clears them (see db-file-store.ts).
 *
 * `hadDatabase` says that this build had a database here: see {@link returnLostDatabase}.
 *
 * It puts the files of the pool in order first, so a start and a restore call it under the restore lock.
 */
export function loadSahPool(hadDatabase = false): Promise<SAHPoolUtil> {
  poolPromise ??= loadSqlite3().then(async (sqlite3) => {
    if (typeof sqlite3.installOpfsSAHPoolVfs !== 'function') {
      throw new DbError(
        'OPFS_UNAVAILABLE',
        'This SQLite build offers neither the OPFS VFS nor its opfs-sahpool fallback, so itemGubbins has nowhere to store your data.',
      );
    }
    await preparePool(hadDatabase);
    return installSahPool(sqlite3, SAHPOOL_DIRECTORY);
  });
  // A failure is not kept: what stopped it is usually another tab that is about to let go.
  poolPromise.catch(() => (poolPromise = null));
  return poolPromise;
}

/**
 * The files of the pool that this worker holds open, or `undefined` when it holds none. A browser may
 * refuse to give a file that has a sync access handle to anything but that handle.
 */
async function heldPoolReader() {
  const pool = await poolPromise?.catch(() => undefined);
  if (!pool) return undefined;
  return async () => {
    const files = new Map<string, Blob>();
    try {
      for (const name of pool.getFileNames()) {
        files.set(name, new Blob([(await pool.exportFile(name)).slice()]));
      }
    } catch (error) {
      throw new PoolUnreadableError(error);
    }
    return files;
  };
}

/** As {@link locateDatabase}, for this worker. It never opens the pool, so it works when that fails. */
export async function locateDatabaseHere(): Promise<DatabaseLocation | null> {
  return locateDatabase(await heldPoolReader());
}

/** A located database of which the build is known. */
type KnownLocation = DatabaseLocation & { readonly build: DatabaseBuild };

/**
 * As {@link locateDatabaseHere}, but it opens the pool when only that can say whose the database is. It
 * throws when the pool does not open: another page has it, or let go of it only a moment ago. Call it inside
 * {@link withRestoreLock}.
 */
async function locateDatabaseForCertain(hadDatabase = false): Promise<KnownLocation | null> {
  const found = await locateDatabaseHere();
  return isKnown(found) ? found : (await locateInOpenPool(found, hadDatabase)).found;
}

const isKnown = (found: DatabaseLocation | null): found is KnownLocation | null => found?.build !== 'unknown';

/**
 * Open the pool, and locate the database again through its own handles. `first` is what was found before.
 * A second answer that differs from it means that something cannot be read, so it is not to be acted on.
 */
async function locateInOpenPool(
  first: DatabaseLocation | null,
  hadDatabase: boolean,
): Promise<{ readonly pool: SAHPoolUtil; readonly found: KnownLocation | null }> {
  const pool = await loadSahPool(hadDatabase);
  const found = await locateDatabaseHere();
  // The names are known now that it is open. One file that cannot be read must not stop SQLite from trying.
  if (!isKnown(found)) {
    if (!(await holdsDatabase(pool))) throw unreadableDatabase();
    return { pool, found: { ...found, build: 'current' } };
  }
  // What could not be read at first was empty, if none of its files had data when this worker opened it. Else
  // it was the database of this build, and any other answer is one that would take its place.
  const isSame = isKnown(first)
    ? !first || (found?.build === first.build && found.store === first.store)
    : found?.build === 'current' || !poolHadDatabase;
  if (!isSame) throw unreadableDatabase();
  return { pool, found };
}

/** True when the open pool has a database that is not empty. One that cannot be read is not empty. */
async function holdsDatabase(pool: SAHPoolUtil): Promise<boolean> {
  if (!pool.getFileNames().includes(DB_FILENAME)) return false;
  try {
    return (await pool.exportFile(DB_FILENAME)).byteLength > 0;
  } catch {
    return true;
  }
}

const unreadableDatabase = () =>
  new DbError(
    'DATABASE_UNREACHABLE',
    'A database store was found, but it cannot be read now. Reload to try again.',
  );

/** What to report when a database does not open. That it is there is what the user has to know first. */
async function openingError(error: unknown, found: DatabaseLocation | null): Promise<DbError> {
  const isThere = found !== null || error instanceof PoolUnreadableError || (await isAnythingStored());
  return DbError.fromUnknown(error, isThere ? 'DATABASE_UNREACHABLE' : 'OPFS_UNAVAILABLE');
}

/** True when any database is here now, although the start did not find it, or had to leave it alone. */
const isAnythingStored = (): Promise<boolean> =>
  locateDatabaseHere().then(
    (found) => found !== null,
    (error) => error instanceof PoolUnreadableError,
  );

/**
 * The database's bytes, with its journal applied where it has one that still can be.
 *
 * For Safe Mode, which must give the user a copy even when nothing can repair it. So a journal that
 * SQLite refuses gives the bytes as they are stored, and says so.
 */
async function repairedOrStored(bytes: Uint8Array, journal: Uint8Array | undefined): Promise<StoredDatabase> {
  if (!journal || journal.byteLength === 0) return { bytes, repaired: true };
  try {
    return { bytes: applyJournal(await loadSqlite3(), bytes, journal), repaired: true };
  } catch (error) {
    console.warn('[itemgubbins] could not apply the journal that was left beside the database', error);
    return { bytes, repaired: false };
  }
}

/** The bytes of a located database, repaired where that is possible. See {@link repairedOrStored}. */
export async function readLocatedDatabase(found: DatabaseLocation): Promise<StoredDatabase> {
  const { file, journal } = await found.read();
  return repairedOrStored(await bytesOf(file), journal ? await bytesOf(journal) : undefined);
}

const bytesOf = async (file: Blob) => new Uint8Array(await file.arrayBuffer());

/**
 * The bytes to adopt from the pool of the app's former name.
 *
 * The old pool is only ever *read*, and never through the VFS (see `sahpool-files.ts`).
 */
async function readFormerDatabase(sqlite3: Sqlite3Static, found: DatabaseLocation): Promise<Uint8Array> {
  const { file, journal } = await found.read();
  const bytes = await bytesOf(file);
  return journal ? applyJournal(sqlite3, bytes, await bytesOf(journal)) : bytes;
}

/**
 * Bring in a database the pool stored under the app's former name.
 *
 * The old pool is not changed until SQLite has opened the copy in the current one, and has left it as
 * it was written. Any failure before then reaches the caller with every byte of the old pool untouched,
 * and with no copy left to hide it from the next start.
 */
async function adoptLegacyPool(
  sqlite3: Sqlite3Static,
  pool: SAHPoolUtil,
  found: KnownLocation | null,
): Promise<void> {
  // An old copy of the app made the old pool after the adoption, and it is not this build's to remove.
  if (found?.build === 'current' && !(await isAdoptedOriginal(sqlite3, found))) return;
  // Without any, the old pool holds only the empty file of a first run that was cut off.
  if (found?.build === 'former') {
    try {
      const bytes = await readFormerDatabase(sqlite3, found);
      await replaceStoredDatabase(pool, bytes);
      const db = openSahPoolDatabase(sqlite3, pool, DB_FILENAME);
      try {
        db.selectValue('SELECT count(*) FROM sqlite_schema;');
      } finally {
        db.close();
      }
      await assertStored(pool, DB_FILENAME, bytes);
      await removeAdoptedPoolDatabase(sqlite3, bytes);
    } catch (error) {
      try {
        removeStoredDatabase(pool);
      } finally {
        // The library can have forgotten a name that is still on the device. The next attempt looks there.
        await releaseHeldPool();
      }
      throw error;
    }
  } else if (found) {
    await deletePoolFile(LEGACY_SAHPOOL_DIRECTORY, FORMER_POOL_FILENAME);
  }
  await deleteLegacySahPoolStore();
}

/**
 * Remove the original of a verified copy, first and in one step. If it stays, an old copy of the app would go
 * on with it, and what is typed there would never come here. So this throws then, for the copy to go. When the
 * original is not whole any more, the copy is the only one, and stays.
 */
async function removeAdoptedPoolDatabase(sqlite3: Sqlite3Static, bytes: Uint8Array): Promise<void> {
  try {
    await deletePoolFile(LEGACY_SAHPOOL_DIRECTORY, FORMER_POOL_FILENAME);
  } catch (error) {
    if (await formerPoolHolds(sqlite3, bytes).catch(() => false)) throw error;
    console.warn('[itemgubbins] the former database could not be removed', error);
  }
}

/** True when the pool of the former name has this same database, with its journal applied. */
async function formerPoolHolds(sqlite3: Sqlite3Static, bytes: Uint8Array): Promise<boolean> {
  const former = await locateFormerDatabase();
  return former?.store === 'sahpool' && isSameDatabase(await readFormerDatabase(sqlite3, former), bytes);
}

/**
 * True when the old pool holds only the original of `current`: the tab was closed after the copy, and before
 * the original went. Nothing was changed in either since.
 */
async function isAdoptedOriginal(sqlite3: Sqlite3Static, current: DatabaseLocation): Promise<boolean> {
  try {
    const former = await locateFormerDatabase();
    if (former?.store !== 'sahpool') return false;
    const [ours, theirs] = await Promise.all([current.read(), former.read()]);
    // A copy that was not used has no journal. Applying one can change the size, so only without one is
    // the size enough to tell them apart.
    if (ours.journal || (!theirs.journal && theirs.file.size !== ours.file.size)) return false;
    return isSameDatabase(await readFormerDatabase(sqlite3, former), await bytesOf(ours.file));
  } catch (error) {
    console.warn('[itemgubbins] could not compare the former database with this one', error);
    return false;
  }
}

/**
 * Put `bytes` in the pool as the database. The present one must hold nothing, or have a whole successor.
 *
 * It goes first, and so does its journal, which would be applied to the new one. `importDb` would write
 * over a file in place. It names a new file only when all of it is there.
 */
async function replaceStoredDatabase(pool: SAHPoolUtil, bytes: Uint8Array): Promise<void> {
  removeStoredDatabase(pool);
  await pool.importDb(DB_FILENAME, bytes);
  await assertStored(pool, DB_FILENAME, bytes);
}

async function assertStored(pool: SAHPoolUtil, name: string, bytes: Uint8Array): Promise<void> {
  if (!isSameDatabase(await pool.exportFile(name), bytes)) {
    throw new DbError('DATABASE_UNREACHABLE', 'The copy of your database does not match the original.');
  }
}

/** Let go of the pool, so that its files can be changed directly. No database may be open in it. */
async function releaseHeldPool(): Promise<void> {
  const held = poolPromise;
  poolPromise = null;
  const pool = await held?.catch(() => null);
  if (pool) await releaseSahPool(pool, SAHPOOL_DIRECTORY);
}

/**
 * Put the files of the pool in order while nothing holds them, which the library cannot do once it has them
 * open: it would open the database that is to be replaced, or the older of two that have one name.
 */
async function preparePool(hadDatabase: boolean): Promise<void> {
  // First, for the same reason as in `restoreIntoPool`.
  await clearDuplicateSlots(SAHPOOL_DIRECTORY);
  await finishPoolRestore(hadDatabase);
  const files = await readPoolFiles(SAHPOOL_DIRECTORY);
  poolHadDatabase = [DB_FILENAME, RESTORED_FILENAME].some((name) => (files?.get(name)?.size ?? 0) > 0);
  try {
    await ensurePoolSlots(SAHPOOL_DIRECTORY);
  } catch (error) {
    // The device is full. The database can still be read, and a write says what is wrong.
    console.warn('[itemgubbins] the database store is short of files, and none could be added', error);
  }
}

/**
 * Replace the database in the pool with `bytes`, so that a stop or a failure at any step leaves one of the
 * two whole. It needs room for the new one once, beside the present one.
 *
 * It throws when the present database stays, and also in the one case that is worse: when the device then
 * loses both. Once the new one has its name the restore is certain, and a later failure is returned: the next
 * start finishes it.
 *
 * Call it inside {@link withRestoreLock}.
 */
export async function restoreIntoPool(bytes: Uint8Array): Promise<{ readonly unfinished: unknown } | null> {
  assertDatabaseBytes(bytes);
  // Only the library makes a new pool.
  if (!(await hasPoolSlots(SAHPOOL_DIRECTORY))) await loadSahPool();
  await releaseHeldPool();
  // Before anything is removed by its name, or a stop in between would leave the older of two that have it.
  await clearDuplicateSlots(SAHPOOL_DIRECTORY);
  // One that waits already is the user's database, and this gives it the name of the present one.
  await finishPoolRestore();

  // The pool cannot keep a write-ahead log, so these two bytes say that the database has none.
  const stored = bytes.slice();
  stored.fill(1, 18, 20);
  try {
    // First, because nothing is changed yet if the device refuses it.
    await markPoolFile(SAHPOOL_DIRECTORY, DB_FILENAME, stored);
    await addPoolFile(SAHPOOL_DIRECTORY, RESTORED_FILENAME, stored);
  } catch (error) {
    // It can have its name although the device then failed. The next start opens it in that case.
    if (await isNextDatabase(stored).catch(() => false)) return { unfinished: error };
    throw error;
  }
  try {
    await finishPoolRestore();
    return null;
  } catch (error) {
    // It had its name and its mark. Only an answer from the device can say that both are gone.
    if (await isNextDatabase(stored).catch(() => true)) return { unfinished: error };
    throw new DbError(
      'RESTORE_LOST',
      'The device lost the restored database while it was stored. Keep your backup file, and restore it again.',
      { cause: error },
    );
  }
}

/** True when the next start opens exactly this database from the pool. */
async function isNextDatabase(bytes: Uint8Array): Promise<boolean> {
  const files = await readPoolFiles(SAHPOOL_DIRECTORY);
  const next = files?.get(RESTORED_FILENAME) ?? files?.get(DB_FILENAME);
  return !!next && isSameDatabase(await bytesOf(next), bytes);
}

/**
 * Put a restored database in its place, if one waits: see {@link RESTORED_FILENAME}. The pool must not be
 * open. It can be run again after a stop at any step.
 *
 * A file gets its name by one write, and a stop during that write leaves it with no name. The library then
 * discards it. So the restored database is copied to its final name, and keeps its first name until the copy
 * is whole. At every moment one whole database has a name that nothing is changing:
 *
 *  1. While the restored one waits, it is the database, and the one that it replaces can go.
 *  2. The copy gets the final name when all of it is on the device.
 *  3. The restored one goes. A stop before then starts again at step 1, before anybody used the copy.
 *
 * A device can have no room for the copy, and that must not stop the start. Then the restored file itself
 * gets the final name. If that is cut off, the only database has no name. Its mark, which was stored before
 * all of this and goes last, says which file it is, and the next start gives the name back.
 */
async function finishPoolRestore(hadDatabase = false): Promise<void> {
  const pool = SAHPOOL_DIRECTORY;
  const files = await readPoolFiles(pool);
  if (!files) return;
  const restored = files.get(RESTORED_FILENAME);
  if (restored && (await isDatabaseFile(restored))) {
    await putRestoredInPlace(restored);
  } else {
    if (restored) {
      console.warn('[itemgubbins] discarded a restored file that is not a database');
      // It is never used, so it does no harm if it stays.
      await removePoolFile(pool, RESTORED_FILENAME).catch(() => {});
    }
    if (!(await nameMarkedFile(pool, DB_FILENAME)) && !files.has(DB_FILENAME)) {
      await returnLostDatabase(hadDatabase);
    }
  }
  await clearPoolMarks(pool, DB_FILENAME).catch((error: unknown) => {
    // The database has its name, and then a mark means nothing.
    console.warn('[itemgubbins] the mark of a restored database could not be removed', error);
  });
}

/** The three steps of {@link finishPoolRestore}. */
async function putRestoredInPlace(restored: Blob): Promise<void> {
  const pool = SAHPOOL_DIRECTORY;
  // Nothing of the database that was here may be applied to the new one.
  for (const suffix of [...DB_SIDECAR_SUFFIXES, '']) await removePoolFile(pool, `${DB_FILENAME}${suffix}`);
  try {
    await addPoolFile(pool, DB_FILENAME, await bytesOf(restored));
  } catch (error) {
    // What has the final name can go only while the one that it is a copy of is there.
    if (!(await isDatabaseFile((await readPoolFiles(pool))?.get(RESTORED_FILENAME)))) throw error;
    console.warn('[itemgubbins] the restored database could not be copied, so it is renamed', error);
    await removePoolFile(pool, DB_FILENAME);
    await renamePoolFile(pool, RESTORED_FILENAME, DB_FILENAME);
    return;
  }
  await removePoolFile(pool, RESTORED_FILENAME);
}

/**
 * Find the database that lost its name when it was given its final one. While a former database is there, a
 * file without a name is a copy of it that was cut off, and the adoption makes a new one. But when this build
 * had a database, the former one was made since by an old copy of the app, and the file without a name is ours.
 */
async function returnLostDatabase(hadDatabase: boolean): Promise<void> {
  if (!hadDatabase && (await locateFormerDatabase())) return;
  if (await nameLostDatabase(SAHPOOL_DIRECTORY, DB_FILENAME)) {
    console.warn('[itemgubbins] the database had lost its name, and has it again');
  }
}

function removeStoredDatabase(pool: SAHPoolUtil): void {
  for (const suffix of [...DB_SIDECAR_SUFFIXES, '']) pool.unlink(`${DB_FILENAME}${suffix}`);
}

/**
 * Make sure that a database from before the rename can be adopted, without adopting it.
 *
 * The photos move before the database does (see `useDatabaseBoot`). This runs before either, so that a
 * database which stays with the old build keeps its photos there. Throws what the adoption would, and
 * otherwise says which build has the database, or that this build has lost its own: see {@link StartPlan}.
 * `hadDatabase` says that an earlier start found a database of this build.
 */
export async function checkLegacyAdoption(hadDatabase: boolean): Promise<StartPlan> {
  const sqlite3 = await loadSqlite3();
  return withRestoreLock(() => planStart(sqlite3, hadDatabase));
}

async function planStart(sqlite3: Sqlite3Static, hadDatabase: boolean): Promise<StartPlan> {
  let found: KnownLocation | null = null;
  try {
    found = await locateDatabaseForCertain(hadDatabase);
    if (found?.build !== 'former') return found?.build ?? null;
    if (hadDatabase && !(await isOwnFormerDatabase(sqlite3, found))) return 'lost';
    if (found.store === 'opfs') {
      requirePrimaryVfs(sqlite3);
      await checkLegacyDatabaseFile(found);
      return 'former';
    }
    const bytes = await readFormerDatabase(sqlite3, found);
    // It needs somewhere to go.
    await loadSahPool(hadDatabase);
    withMemoryDatabase(sqlite3, { bytes, readOnly: true }, (db) =>
      db.selectValue('SELECT count(*) FROM sqlite_schema;'),
    );
    return 'former';
  } catch (error) {
    throw await openingError(error, found);
  }
}

/** When that cannot be said, it is not: the start then leaves it as it is, and the user reads of the loss. */
async function isOwnFormerDatabase(sqlite3: Sqlite3Static, found: DatabaseLocation): Promise<boolean> {
  try {
    return await namesPhotoOfThisBuild(sqlite3, await readFormerDatabase(sqlite3, found));
  } catch (error) {
    console.warn('[itemgubbins] could not read whose photos the former database has', error);
    return false;
  }
}

/** Which VFS a database opened *right now* would live on. */
export type DbVfsTarget = 'opfs' | 'sahpool';

/**
 * Resolve the VFS to use: whichever already holds this origin's database, and only where there
 * is none, whichever this browser can actually provide.
 *
 * Shared with the file-store operations so a restore writes where the next boot will read
 * (issue #255) — including on a fresh install, where nothing on disk answers the question and
 * only the loaded module can say whether the primary VFS registered.
 */
export async function resolveVfsTarget(): Promise<DbVfsTarget> {
  return vfsTargetOf(await locateDatabaseHere());
}

async function vfsTargetOf(found: DatabaseLocation | null): Promise<DbVfsTarget> {
  if (found) return found.store;
  if (await hasSahPoolStore()) return 'sahpool';
  return hasPrimaryVfs(await loadSqlite3()) ? 'opfs' : 'sahpool';
}

/**
 * Open the live database. `expected` is the build that {@link checkLegacyAdoption} named, and a database of
 * the former build is adopted only when it is `'former'`: the photos moved, or did not, because of it. When it is
 * `'lost'`, a new database is made beside that one.
 */
export async function bootstrapDatabase(expected?: StartPlan): Promise<BootstrapResult> {
  const sqlite3 = await loadSqlite3();
  const { db, vfs } = await openConnection(sqlite3, expected);

  try {
    // Enforce referential integrity for every connection (spec §7.5 relies on it).
    db.exec('PRAGMA foreign_keys = ON;');
  } catch (err) {
    db.close();
    throw DbError.fromUnknown(err, 'INIT_FAILED');
  }

  const fts5Available = probeFts5(db);
  if (!fts5Available) {
    db.close();
    throw new DbError(
      'FTS5_UNAVAILABLE',
      'This SQLite WASM build does not include the FTS5 extension, which itemGubbins requires for full-text search (spec §2.2.1a). The official @sqlite.org/sqlite-wasm build is expected to bundle it.',
    );
  }

  return {
    sqlite3,
    db,
    sqliteVersion: sqlite3.version.libVersion,
    fts5Available,
    vfs,
    filename: DB_FILENAME,
  };
}

/**
 * A read-only copy, in memory, of a database that is still the former build's, or `null` when there is
 * none to adopt.
 *
 * Only the start adopts a database, because the photos have to move with it. A rescue on the error
 * screen can run when the start has refused to, and must still be able to read the user's data.
 */
export async function openFormerCopy(): Promise<BootstrapResult | null> {
  const located = await locateDatabaseHere();
  const found = isKnown(located) ? located : await withRestoreLock(() => locateDatabaseForCertain());
  if (found?.build !== 'former') return null;
  const sqlite3 = await loadSqlite3();
  try {
    const { file, journal } = await found.read();
    const stored = await bytesOf(file);
    const bytes = journal ? applyJournal(sqlite3, stored, await bytesOf(journal)) : stored;
    return {
      sqlite3,
      db: openMemoryDatabase(sqlite3, { bytes, readOnly: true }),
      sqliteVersion: sqlite3.version.libVersion,
      fts5Available: true,
      vfs: 'memory',
      filename: DB_FILENAME,
    };
  } catch (error) {
    throw await openingError(error, found);
  }
}

/**
 * Open the live database on whichever VFS {@link resolveVfsTarget} names.
 *
 * It is located once, and that answer decides all the rest. All of it is one piece of work under the restore
 * lock, so that a restore, or another start, comes before it or after it. A new database is created only when
 * there is none: one that is created although a database was found would hide it.
 */
function openConnection(
  sqlite3: Sqlite3Static,
  expected: StartPlan | undefined,
): Promise<{ db: OpfsDatabase; vfs: string }> {
  return withRestoreLock(async () => {
    const found = withoutOthers(await locateDatabaseHere(), expected);
    if ((await vfsTargetOf(found)) === 'sahpool') return openOnSahPool(sqlite3, found, expected);
    return { db: await openPlainDatabase(sqlite3, found, expected), vfs: OPFS_VFS };
  });
}

/** Open the database on the primary VFS. It must have been located under the restore lock, which is still held. */
async function openPlainDatabase(
  sqlite3: Sqlite3Static,
  found: DatabaseLocation | null,
  expected: StartPlan | undefined,
): Promise<OpfsDatabase> {
  requirePrimaryVfs(sqlite3);
  try {
    assertExpected(found, expected);
    const { staleSidecar, cause } = await finishPlainRestore();
    if (staleSidecar) {
      throw new DbError(
        'DATABASE_UNREACHABLE',
        `Your restored data is safe, but ${staleSidecar} from the previous database cannot be removed. ` +
          `Close any other itemGubbins tabs and reload. (${String(cause)})`,
      );
    }
    await settlePlainDatabase(found);
    // Both flags open it for reading and writing. Only 'c' creates one that does not exist.
    return new sqlite3.oo1.OpfsDb(DB_FILENAME, found ? 'w' : 'c');
  } catch (err) {
    throw await openingError(err, found);
  }
}

/** What the start has to do with: not a database of the former build, when this build has lost its own. */
const withoutOthers = <T extends DatabaseLocation>(found: T | null, expected: StartPlan | undefined) =>
  expected === 'lost' && found?.build === 'former' ? null : found;

/** Refuse to open what the check before the photos moved did not find. */
function assertExpected(found: DatabaseLocation | null, expected: StartPlan | undefined): void {
  if (!found && expected && expected !== 'lost') throw unreadableDatabase();
  if (found?.build === 'former' && expected !== 'former') {
    throw new DbError(
      'DATABASE_UNREACHABLE',
      'Your data from Gubbins was found, but it is not moved to itemGubbins yet. Reload to move it.',
    );
  }
}

/** Refuse to go on when the database is in the primary VFS and this page cannot reach it. */
function requirePrimaryVfs(sqlite3: Sqlite3Static): void {
  if (!hasPrimaryVfs(sqlite3)) {
    // Only reachable with a database already sitting in the primary VFS, which is exactly when
    // the fallback must *not* be used: opening a pool here would present an empty app and let
    // the user write into a second database, while the real one stays on disk out of reach.
    throw new DbError(
      'DATABASE_UNREACHABLE',
      'Your data is held in this browser’s OPFS storage, which is not reachable right now. That ' +
        'usually means the page is no longer cross-origin isolated (COOP/COEP): reload, and if it ' +
        'persists, check that nothing between you and the site is stripping those headers.',
    );
  }
}

/**
 * Open the database on the fallback VFS, or on the primary one when the pool turns out to be empty. The
 * restore lock is held.
 */
async function openOnSahPool(
  sqlite3: Sqlite3Static,
  first: DatabaseLocation | null,
  expected: StartPlan | undefined,
): Promise<{ db: OpfsDatabase; vfs: string }> {
  try {
    // Again, because this build's pool can be read for certain only once it is open.
    const { pool, found: opened } = await locateInOpenPool(first, expected === 'lost');
    const found = withoutOthers(opened, expected);
    // The pool could not be read at first, and is empty. The database is the plain file, which stays one.
    if (found?.store === 'opfs') {
      return { db: await openPlainDatabase(sqlite3, found, expected), vfs: OPFS_VFS };
    }
    assertExpected(found, expected);
    if (expected !== 'lost') await adoptLegacyPool(sqlite3, pool, found);
    return { db: openSahPoolDatabase(sqlite3, pool, DB_FILENAME), vfs: pool.vfsName };
  } catch (err) {
    throw await openingError(err, first);
  }
}

/**
 * Whether sqlite-wasm registered the primary OPFS VFS in this worker. It only materialises
 * under cross-origin isolation (COOP/COEP → SharedArrayBuffer), and on WebKit only from Safari
 * 17 — so its absence describes the *environment*, not the build.
 */
function hasPrimaryVfs(sqlite3: Sqlite3Static): boolean {
  return typeof sqlite3.oo1.OpfsDb === 'function';
}

/**
 * Authoritative FTS5 availability check: attempt to create (and drop) a temporary
 * FTS5 virtual table. A `PRAGMA compile_options` scan can miss build nuances; a
 * real CREATE is definitive. Uses the `temp` schema so the persistent DB is never
 * touched (spec §2.2.1a, §1.2).
 */
function probeFts5(db: Database): boolean {
  try {
    db.exec('CREATE VIRTUAL TABLE temp.__itemgubbins_fts5_probe USING fts5(content);');
    db.exec('DROP TABLE temp.__itemgubbins_fts5_probe;');
    return true;
  } catch {
    return false;
  }
}

/** Read a live diagnostics snapshot, including the current schema version. */
export function readDiagnostics(boot: BootstrapResult): DbDiagnostics {
  const userVersion = Number(boot.db.selectValue('PRAGMA user_version') ?? 0);
  return {
    sqliteVersion: boot.sqliteVersion,
    fts5Available: boot.fts5Available,
    vfs: boot.vfs,
    opfs: true,
    userVersion,
    filename: boot.filename,
  };
}
