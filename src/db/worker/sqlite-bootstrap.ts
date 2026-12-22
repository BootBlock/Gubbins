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
 * *Which* one is used is decided by `detectDbStorageLayout` from what is already on disk (see
 * db-storage.ts) — preferring one over an existing database in the other would present an
 * empty app beside data that is still there.
 *
 * Runs exclusively inside the database Web Worker (§2.2.2).
 */
import sqlite3InitModule, {
  type OpfsDatabase,
  type SAHPoolUtil,
  type Sqlite3Static,
} from '@sqlite.org/sqlite-wasm';
import { DbError } from '../errors';
import { DB_FILENAME } from '../db-file';
import { adoptLegacyDatabaseFile, checkLegacyDatabaseFile } from '../legacy-database';
import {
  DB_SIDECAR_SUFFIXES,
  LEGACY_DB_BASENAME,
  LEGACY_SAHPOOL_DIRECTORY,
  OPFS_VFS,
  SAHPOOL_DIRECTORY,
  deleteLegacySahPoolStore,
  detectDbStorageLayout,
} from '../db-storage';
import { readPoolFiles } from '../sahpool-files';
import { applyJournal, withMemoryDatabase } from './memory-database';
import { installSahPool, openSahPoolDatabase } from './sah-pool';
import type { DbDiagnostics, StoredDatabase } from '../rpc/protocol';

export interface BootstrapResult {
  readonly sqlite3: Sqlite3Static;
  readonly db: OpfsDatabase;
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

/**
 * Install (once) and return the SAHPool VFS.
 *
 * Also the only way to reach the database *file* under that VFS: the pool stores its files
 * under opaque names it maps internally, so this handle — not an OPFS directory listing — is
 * what reads, replaces or clears them (see db-file-store.ts).
 */
export function loadSahPool(): Promise<SAHPoolUtil> {
  poolPromise ??= loadSqlite3().then((sqlite3) => {
    if (typeof sqlite3.installOpfsSAHPoolVfs !== 'function') {
      throw new DbError(
        'OPFS_UNAVAILABLE',
        'This SQLite build offers neither the OPFS VFS nor its opfs-sahpool fallback, so itemGubbins has nowhere to store your data.',
      );
    }
    return installSahPool(sqlite3, SAHPOOL_DIRECTORY);
  });
  // A failure is not kept: what stopped it is usually another tab that is about to let go.
  poolPromise.catch(() => (poolPromise = null));
  return poolPromise;
}

/** The database's name inside a pool from before the app was renamed from Gubbins. */
const LEGACY_POOL_FILENAME = `/${LEGACY_DB_BASENAME}`;

/**
 * The database's bytes, with its journal applied where it has one that still can be.
 *
 * For Safe Mode, which must give the user a copy even when nothing can repair it. So a journal that
 * SQLite refuses gives the bytes as they are stored, and says so.
 */
export async function repairedOrStored(
  bytes: Uint8Array,
  journal: Uint8Array | undefined,
): Promise<StoredDatabase> {
  if (!journal || journal.byteLength === 0) return { bytes, repaired: true };
  try {
    return { bytes: applyJournal(await loadSqlite3(), bytes, journal), repaired: true };
  } catch (error) {
    console.warn('[itemgubbins] could not apply the journal that was left beside the database', error);
    return { bytes, repaired: false };
  }
}

/** The database and journal in a pool from before the rename, or `null` when it holds none. */
async function readLegacyPool(): Promise<{ bytes: Uint8Array; journal: Uint8Array } | null> {
  const files = await readPoolFiles(LEGACY_SAHPOOL_DIRECTORY);
  const database = files?.get(LEGACY_POOL_FILENAME);
  if (!database) return null;
  const read = async (file: Blob | undefined) => new Uint8Array(file ? await file.arrayBuffer() : []);
  return { bytes: await read(database), journal: await read(files?.get(`${LEGACY_POOL_FILENAME}-journal`)) };
}

/**
 * The raw bytes of a database still under the former name, or `null` when there is none. For Safe
 * Mode: a database that could not be adopted must still be one the user can save a copy of.
 */
export async function readLegacyPoolDatabase(): Promise<StoredDatabase | null> {
  const legacy = await readLegacyPool();
  return legacy && (await repairedOrStored(legacy.bytes, legacy.journal));
}

/**
 * The bytes to adopt from the pool of the app's former name, or `null` when there are none to adopt.
 *
 * The old pool is only ever *read*, and never through the VFS (see `sahpool-files.ts`).
 */
async function readAdoptableDatabase(sqlite3: Sqlite3Static, pool: SAHPoolUtil): Promise<Uint8Array | null> {
  const legacy = await readLegacyPool();
  if (!legacy) return null;
  // A database already in the current pool is never replaced. An empty file is not a database: it is
  // what a run leaves if it stops before its first commit.
  const current = pool.getFileNames().includes(DB_FILENAME) ? await pool.exportFile(DB_FILENAME) : null;
  if (current && current.byteLength > 0) return null;
  return legacy.journal.byteLength > 0 ? applyJournal(sqlite3, legacy.bytes, legacy.journal) : legacy.bytes;
}

/**
 * Bring in a database the pool stored under the app's former name.
 *
 * The old pool is not changed until SQLite has opened the copy in the current one, and has left it as
 * it was written. Any failure before then reaches the caller with every byte of the old pool untouched,
 * and with no copy left to hide it from the next start.
 */
async function adoptLegacyPool(sqlite3: Sqlite3Static, pool: SAHPoolUtil): Promise<void> {
  const bytes = await readAdoptableDatabase(sqlite3, pool);
  if (!bytes) return;
  if (bytes.byteLength > 0) {
    // Anything here belongs to an empty database. Its journal would be applied to the new one, and
    // roll it back to nothing. The database file goes too: `importDb` would write over it in place, and
    // then a copy that is cut off part-way has the name of a whole one.
    removeStoredDatabase(pool);
    try {
      await pool.importDb(DB_FILENAME, bytes);
      const db = openSahPoolDatabase(sqlite3, pool, DB_FILENAME);
      try {
        db.selectValue('SELECT count(*) FROM sqlite_schema;');
      } finally {
        db.close();
      }
      if (!isSameDatabase(await pool.exportFile(DB_FILENAME), bytes)) {
        throw new DbError('OPFS_UNAVAILABLE', 'The copy of your database does not match the original.');
      }
    } catch (error) {
      removeStoredDatabase(pool);
      throw error;
    }
  }
  await deleteLegacySahPoolStore();
}

function removeStoredDatabase(pool: SAHPoolUtil): void {
  for (const suffix of [...DB_SIDECAR_SUFFIXES, '']) pool.unlink(`${DB_FILENAME}${suffix}`);
}

/**
 * Make sure that a database from before the rename can be adopted, without adopting it.
 *
 * The photos move before the database does (see `useDatabaseBoot`). This runs before either, so that a
 * database which stays with the old build keeps its photos there. Throws what the adoption would.
 */
export async function checkLegacyAdoption(): Promise<void> {
  const sqlite3 = await loadSqlite3();
  try {
    if ((await resolveVfsTarget()) === 'opfs') {
      requirePrimaryVfs(sqlite3);
      await checkLegacyDatabaseFile();
      return;
    }
    if (!(await readLegacyPool())) return;
    const bytes = await readAdoptableDatabase(sqlite3, await loadSahPool());
    if (!bytes || bytes.byteLength === 0) return;
    withMemoryDatabase(sqlite3, { bytes, readOnly: true }, (db) =>
      db.selectValue('SELECT count(*) FROM sqlite_schema;'),
    );
  } catch (error) {
    throw DbError.fromUnknown(error, 'OPFS_UNAVAILABLE');
  }
}

/** Compare two database files, without the two header bytes that `importDb` sets to turn WAL off. */
function isSameDatabase(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, at) => byte === b[at] || at === 18 || at === 19);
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
  const layout = await detectDbStorageLayout();
  if (layout !== 'none') return layout === 'opfs' ? 'opfs' : 'sahpool';
  return hasPrimaryVfs(await loadSqlite3()) ? 'opfs' : 'sahpool';
}

export async function bootstrapDatabase(): Promise<BootstrapResult> {
  const sqlite3 = await loadSqlite3();
  const { db, vfs } = await openConnection(sqlite3);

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

/** Open the live database on whichever VFS {@link resolveVfsTarget} names. */
async function openConnection(sqlite3: Sqlite3Static): Promise<{ db: OpfsDatabase; vfs: string }> {
  if ((await resolveVfsTarget()) === 'sahpool') return openOnSahPool(sqlite3);

  requirePrimaryVfs(sqlite3);
  try {
    await adoptLegacyDatabaseFile();
    // Flags 'c': open read-write, creating the database file if it does not exist.
    return { db: new sqlite3.oo1.OpfsDb(DB_FILENAME, 'c'), vfs: OPFS_VFS };
  } catch (err) {
    throw DbError.fromUnknown(err, 'OPFS_UNAVAILABLE');
  }
}

/** Refuse to go on when the database is in the primary VFS and this page cannot reach it. */
function requirePrimaryVfs(sqlite3: Sqlite3Static): void {
  if (!hasPrimaryVfs(sqlite3)) {
    // Only reachable with a database already sitting in the primary VFS, which is exactly when
    // the fallback must *not* be used: opening a pool here would present an empty app and let
    // the user write into a second database, while the real one stays on disk out of reach.
    throw new DbError(
      'OPFS_UNAVAILABLE',
      'Your data is held in this browser’s OPFS storage, which is not reachable right now. That ' +
        'usually means the page is no longer cross-origin isolated (COOP/COEP): reload, and if it ' +
        'persists, check that nothing between you and the site is stripping those headers.',
    );
  }
}

/** Open the database on the fallback VFS, mapping every failure onto `OPFS_UNAVAILABLE`. */
async function openOnSahPool(sqlite3: Sqlite3Static): Promise<{ db: OpfsDatabase; vfs: string }> {
  let pool: SAHPoolUtil;
  try {
    pool = await loadSahPool();
    await adoptLegacyPool(sqlite3, pool);
    return { db: openSahPoolDatabase(sqlite3, pool, DB_FILENAME), vfs: pool.vfsName };
  } catch (err) {
    throw DbError.fromUnknown(err, 'OPFS_UNAVAILABLE');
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
function probeFts5(db: OpfsDatabase): boolean {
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
