/**
 * A database that is under the app's former name, **beside** the one of this build.
 *
 * The app was renamed from Gubbins and took its data with it. But an installed copy of the old app can still
 * be opened, and it then makes a database of its own. A database of this build always wins (see
 * `locateDatabase`), so what is in that one never comes here by itself. These operations let the user know
 * that it is there, save a copy of it, and then delete it.
 *
 * It is read into memory and never opened where it is stored, so nothing but the deletion changes it. All of
 * them refuse while this build has no database of its own: the one under the former name is then the user's
 * data on its way here, and not a leftover.
 */
import type { Database } from '@sqlite.org/sqlite-wasm';
import { WIPE_FILTER, buildLocalSnapshot } from '@/features/sync/snapshot';
import { deletePoolFile } from '../sahpool-files';
import { removeFile } from '@/lib/opfs-move';
import {
  DB_SIDECAR_SUFFIXES,
  FORMER_POOL_FILENAME,
  LEGACY_DB_BASENAME,
  LEGACY_SAHPOOL_DIRECTORY,
  buildOf,
  deleteLegacySahPoolStore,
  locateFormerDatabaseIn,
  type DatabaseFiles,
  type DatabaseLocation,
} from '../db-storage';
import { BASELINE_REVISION_KEY } from '../migrations/migration';
import { ITEM_HISTORY_TABLE, SYNC_TABLES, type SyncTable } from '../repositories/tombstone';
import type { SqlParams, SqlRow } from '../rpc/driver';
import type { LeftoverCopy, LeftoverDatabase, LeftoverDeletion } from '../rpc/protocol';
import { createLocalDriver } from './local-driver';
import { openMemoryDatabase, withMemoryDatabase } from './memory-database';
import { loadSqlite3, locateDatabaseHere, readLocatedDatabase } from './sqlite-bootstrap';

type Store = DatabaseLocation['store'];

/**
 * The databases under the former name beside this build's own, except the ones in `ignored`, by fingerprint.
 * A store that cannot be read now is left out, and the next start looks again.
 */
export async function findLeftoverDatabases(ignored: readonly string[]): Promise<LeftoverDatabase[]> {
  const found: LeftoverDatabase[] = [];
  for (const store of ['opfs', 'sahpool'] as const) {
    try {
      const files = await filesIn(store);
      if (!files) continue;
      const fingerprint = await fingerprintOf(store, files);
      if (ignored.includes(fingerprint)) continue;
      // Only now, because the answer can need all of this build's own store to be read.
      if (!(await hasOwnDatabase())) return [];
      found.push({ store, fingerprint, hasContent: await hasContent(files) });
    } catch (error) {
      console.warn(`[itemgubbins] could not look for a former database in ${store}`, error);
    }
  }
  return found;
}

/** All that a backup needs from a leftover database, or `null` when there is none in this store. */
export async function copyLeftoverDatabase(store: Store): Promise<LeftoverCopy | null> {
  await requireOwnDatabase();
  const files = await filesIn(store);
  if (!files) return null;
  const { bytes, repaired } = await readFiles(files);
  const digest = await digestOf(files);
  const db = openMemoryDatabase(await loadSqlite3(), { bytes, readOnly: true });
  try {
    const refuse = () => {
      throw new Error('A database under the former name is only read.');
    };
    const driver = createLocalDriver({
      query: (sql: string, params?: SqlParams) => db.selectObjects(sql, params) as SqlRow[],
      execute: refuse,
      transaction: refuse,
    });
    const skipped: string[] = [];
    // An older build can lack a table that this one has.
    const snapshot = await buildLocalSnapshot(driver, Date.now(), {
      skipUnreadable: true,
      onSkipped: (part) => skipped.push(part),
    });
    return {
      bytes,
      snapshot,
      baselineRevision: baselineOf(db),
      complete: repaired && !skipped.length,
      digest,
    };
  } finally {
    db.close();
  }
}

/**
 * Delete a leftover database, if it is still the one with this `digest`, which is the one that was copied.
 * The database goes first and in one step, so a failure leaves all of it.
 */
export async function deleteLeftoverDatabase(store: Store, digest: string): Promise<LeftoverDeletion> {
  await requireOwnDatabase();
  const files = await filesIn(store);
  if (files) {
    if ((await digestOf(files)) !== digest) return 'changed';
    if (store === 'sahpool') await deletePoolFile(LEGACY_SAHPOOL_DIRECTORY, FORMER_POOL_FILENAME);
    else await removeFile(await navigator.storage.getDirectory(), LEGACY_DB_BASENAME);
  }
  if (store === 'sahpool') await deleteLegacySahPoolStore();
  else {
    const root = await navigator.storage.getDirectory();
    for (const suffix of DB_SIDECAR_SUFFIXES) {
      // Without its database it does no harm.
      await removeFile(root, `${LEGACY_DB_BASENAME}${suffix}`).catch(() => {});
    }
  }
  return 'deleted';
}

const hasOwnDatabase = async () => buildOf(await locateDatabaseHere()) === 'current';

async function requireOwnDatabase(): Promise<void> {
  if (!(await hasOwnDatabase())) throw new Error('This build has no database, so the former one is in use.');
}

const filesIn = async (store: Store) => (await (await locateFormerDatabaseIn(store))?.read()) ?? null;

const readFiles = (files: DatabaseFiles) =>
  readLocatedDatabase({ build: 'former', store: 'opfs', read: async () => files });

/** Where SQLite keeps its count of the transactions that changed the file. */
const CHANGE_COUNTER = [24, 28] as const;

/** A value that is another one when the database was changed. It is cheap, because each start asks for it. */
async function fingerprintOf(store: Store, { file, journal }: DatabaseFiles): Promise<string> {
  const counter = new Uint8Array(await file.slice(...CHANGE_COUNTER).arrayBuffer());
  return [store, file.size, journal?.size ?? 0, counter.join('.')].join(':');
}

/** What identifies the content of a database and its journal. A deletion asks for no less than this. */
async function digestOf({ file, journal }: DatabaseFiles): Promise<string> {
  const digests = [file, journal ?? new Blob()].map(async (blob) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())).join('.'),
  );
  return (await Promise.all(digests)).join(':');
}

/**
 * Whether the user put anything in a database. One that cannot be read counts, because the user has to be
 * told about it.
 */
async function hasContent(files: DatabaseFiles): Promise<boolean> {
  try {
    const { bytes } = await readFiles(files);
    return withMemoryDatabase(await loadSqlite3(), { bytes, readOnly: true }, hasUserContent);
  } catch {
    return true;
  }
}

/** The settings that devices share. A copy leaves them out, so they are no content. */
const SETTINGS_TABLE: SyncTable = 'settings';

/** Any row that a backup takes and that was not there from the first start. */
function hasUserContent(db: Database): boolean {
  const present = new Set(db.selectValues("SELECT name FROM sqlite_schema WHERE type = 'table';"));
  if (!present.has('items')) throw new Error('This is no database of the app.');
  return [...SYNC_TABLES, ITEM_HISTORY_TABLE].some((table) => {
    if (table === SETTINGS_TABLE || !present.has(table)) return false;
    // The rows that every new database has are the ones that a restore cannot delete.
    const added = (WIPE_FILTER as Partial<Record<string, string>>)[table] ?? '1';
    return db.selectValue(`SELECT EXISTS (SELECT 1 FROM "${table}" WHERE ${added});`) === 1;
  });
}

function baselineOf(db: Database): string | null {
  try {
    const stamp = db.selectValue('SELECT value FROM app_meta WHERE key = ?;', [BASELINE_REVISION_KEY]);
    return stamp == null ? null : String(stamp);
  } catch {
    return null;
  }
}
