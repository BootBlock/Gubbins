/**
 * Reading, replacing and clearing the database **file**, on whichever VFS holds it (issue #255).
 *
 * Under the primary `opfs` VFS the database is a plain OPFS file, so Safe Mode's rescue actions
 * reach it straight from the main thread — deliberately, since the crash screen is exactly where
 * the worker may be the thing that failed. Under the `opfs-sahpool` fallback there is no such
 * file: the pool maps names to opaque handles it alone can resolve, so the same three operations
 * have to run *here*, beside the VFS.
 *
 * Every one of them runs **without opening the database** (the worker dispatches them ahead of
 * `ensureBoot`), because the state they exist to rescue is precisely the one where it cannot be
 * opened. They do require the caller to have closed any live connection first: importing over or
 * wiping a file that is still open is undefined behaviour in the pool.
 */
import {
  DB_BASENAME,
  deleteLegacySahPoolStore,
  deletePlainDatabaseFiles,
  withRestoreLock,
  writePlainDatabaseFile,
} from '../db-storage';
import {
  loadSahPool,
  locateDatabaseHere,
  readLocatedDatabase,
  resolveVfsTarget,
  restoreIntoPool,
} from './sqlite-bootstrap';
import type { StoredDatabase, WriteDatabaseFileResult } from '../rpc/protocol';

/**
 * The raw bytes of the stored database, or `null` when this origin has none.
 *
 * A database that has a journal is copied with the interrupted transaction rolled back, because a
 * file without its journal may be torn. {@link StoredDatabase.repaired} says when that failed.
 *
 * It reads the file rather than the *database*, so a corrupt one still comes back, which is the whole
 * point of a restore point. It does not open the pool either, because that can be what failed.
 */
export async function readDatabaseFile(): Promise<StoredDatabase | null> {
  const found = await locateDatabaseHere();
  return found && (await readLocatedDatabase(found));
}

/**
 * Replace the stored database with raw SQLite bytes, clearing the previous session's journal.
 *
 * Writes to wherever the *next* boot will look, which on a fresh install is a question only
 * this side can answer — that is why the main thread delegates here rather than always writing
 * the plain file, which the fallback VFS would never read.
 */
export function writeDatabaseFile(bytes: Uint8Array): Promise<WriteDatabaseFileResult> {
  return withRestoreLock(() => replaceDatabaseFile(bytes));
}

async function replaceDatabaseFile(bytes: Uint8Array): Promise<WriteDatabaseFileResult> {
  if ((await resolveVfsTarget()) === 'sahpool') {
    const result = await restoreIntoPool(bytes);
    if (result) console.error('[itemgubbins] the restore is not finished yet', result.unfinished);
    return { staleSidecar: result && DB_BASENAME };
  }
  const { staleSidecar } = await writePlainDatabaseFile(bytes);
  return { staleSidecar };
}

/**
 * Delete the stored database and its sidecars.
 *
 * The authoritative half of the Safe Mode purge on the fallback VFS: the pool's files are held
 * open by this worker, so a main-thread `removeEntry` on its directory can fail outright while
 * the handles are live. `wipeFiles` releases and blanks every slot instead.
 */
export async function wipeDatabaseFiles(): Promise<void> {
  if ((await resolveVfsTarget()) === 'sahpool') {
    const pool = await loadSahPool();
    await pool.wipeFiles();
    // A pool left under the former name would otherwise be adopted by the next boot.
    await deleteLegacySahPoolStore();
    return;
  }
  await deletePlainDatabaseFiles();
}
