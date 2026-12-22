/**
 * Using sqlite-wasm's `opfs-sahpool` VFS without the ways it can lose a database, or lock it up.
 *
 * All are behaviours of the library, and all are proven against the real module in
 * `sqlite-bootstrap.pool.test.ts`.
 */
import type { OpfsDatabase, SAHPoolUtil, Sqlite3Static, WasmPointer } from '@sqlite.org/sqlite-wasm';
import { SLOT_DIRECTORY } from '../sahpool-files';

/**
 * How many files the SAHPool VFS keeps open. One database needs slots for itself, its rollback
 * journal and a temp file; the library's guidance is "at least twice the number of expected
 * database files… may need to be higher than three times". Eight is that, with room for the
 * transient extra a restore's import takes — and eight open handles cost nothing.
 */
const SAHPOOL_CAPACITY = 8;

/**
 * Install the VFS over the pool in `directory`, creating the pool if there is none.
 *
 * **A failure leaves the pool on disk, and leaves nothing open.** The library opens all the files of a
 * pool at the same time. When any one of them cannot be opened, even for a moment (another tab may
 * still be letting go of it), it does two things that must not happen:
 *
 *  - It deletes the whole directory, and the database with it.
 *  - It closes only the files that are open by then. The others open a moment later and stay open, so
 *    nothing can use the pool again until this worker ends: not a second try, and not a rescue copy.
 *
 * There is no option to stop either, so while the VFS is being installed this worker's directory
 * handles refuse to remove a pool, and each file that opens is noted so that it can be closed. Nothing
 * else runs in the worker at that time, because it takes one request at a time.
 */
export async function installSahPool(sqlite3: Sqlite3Static, directory: string): Promise<SAHPoolUtil> {
  const directories = globalThis.FileSystemDirectoryHandle?.prototype;
  const files = globalThis.FileSystemFileHandle?.prototype;
  const removeEntry = directories?.removeEntry;
  const createSyncAccessHandle = files?.createSyncAccessHandle;
  const opened: Promise<FileSystemSyncAccessHandle>[] = [];
  if (directories && removeEntry) {
    directories.removeEntry = function (name, options) {
      if (name === directory || name === SLOT_DIRECTORY) {
        return Promise.reject(new Error('The database store is kept when it cannot be opened.'));
      }
      return removeEntry.call(this, name, options);
    };
  }
  if (files && createSyncAccessHandle) {
    files.createSyncAccessHandle = function (...options) {
      const handle = createSyncAccessHandle.apply(this, options);
      opened.push(handle);
      return handle;
    };
  }
  let pool: SAHPoolUtil | undefined;
  try {
    const options = {
      directory,
      initialCapacity: SAHPOOL_CAPACITY,
      // The library remembers a failure, and would report it again without looking. Documented, but
      // missing from its type declarations.
      forceReinitIfPreviouslyFailed: true,
    };
    pool = await sqlite3.installOpfsSAHPoolVfs(options);
    // An install that was interrupted can leave a pool that is too small to hold a journal. It is
    // only safe to add slots before there is a database.
    if (pool.getFileCount() === 0) await pool.reserveMinimumCapacity(SAHPOOL_CAPACITY);
    return pool;
  } catch (error) {
    // Unregisters a pool that did install, so that the next try does not get this one back.
    await pool?.removeVfs().catch(() => {});
    for (const handle of await Promise.allSettled(opened)) {
      // Closing one that is closed already does nothing.
      if (handle.status === 'fulfilled') handle.value.close();
    }
    throw error;
  } finally {
    if (directories && removeEntry) directories.removeEntry = removeEntry;
    if (files && createSyncAccessHandle) files.createSyncAccessHandle = createSyncAccessHandle;
  }
}

/**
 * Close every file of an installed pool, and leave the pool on disk. The library's own way to do the first
 * is the one that deletes the pool too, so this refuses it that part. No database may be open in it.
 */
export async function releaseSahPool(pool: SAHPoolUtil, directory: string): Promise<void> {
  const directories = globalThis.FileSystemDirectoryHandle.prototype;
  const { removeEntry } = directories;
  directories.removeEntry = function (name, options) {
    if (name === directory || name === SLOT_DIRECTORY) {
      return Promise.reject(new Error('The database store is kept when it is closed.'));
    }
    return removeEntry.call(this, name, options);
  };
  try {
    await pool.removeVfs();
  } finally {
    directories.removeEntry = removeEntry;
  }
}

/**
 * Open a database in the pool, so that SQLite repairs what an unclean shutdown left behind.
 *
 * A transaction that was cut off leaves a journal, and the next connection must roll it back. SQLite
 * first asks the VFS whether another connection is still writing, and this VFS always says yes. So
 * the journal is ignored, and the half-written database is read as if it were whole. The true answer
 * is always no: a pool's files are open in one worker only, and that worker has one connection. This
 * gives SQLite that answer before it first reads the file.
 */
export function openSahPoolDatabase(
  sqlite3: Sqlite3Static,
  pool: SAHPoolUtil,
  filename: string,
): OpfsDatabase {
  const db = new pool.OpfsSAHPoolDb(filename);
  try {
    reportNoOtherWriter(sqlite3, db);
  } catch (error) {
    db.close();
    throw error;
  }
  return db;
}

/** VFS method tables already changed, by address. Every file of one pool shares a table. */
const patched = new WeakMap<Sqlite3Static, Set<unknown>>();

function reportNoOtherWriter(sqlite3: Sqlite3Static, db: OpfsDatabase): void {
  const { capi, wasm } = sqlite3;
  const stack = wasm.pstack.pointer;
  try {
    const out = wasm.pstack.allocPtr();
    db.checkRc(capi.sqlite3_file_control(db.pointer!, 'main', capi.SQLITE_FCNTL_FILE_POINTER, out));
    const table = new capi.sqlite3_file(wasm.peekPtr(out)).$pMethods;

    const done = patched.get(sqlite3) ?? new Set();
    patched.set(sqlite3, done);
    if (done.has(table)) return;
    const methods = new capi.sqlite3_io_methods(table) as unknown as { $xCheckReservedLock: WasmPointer };
    methods.$xCheckReservedLock = wasm.installFunction('i(pp)', (_file: number, isReserved: number) => {
      wasm.poke32(isReserved, 0);
      return 0;
    });
    done.add(table);
  } finally {
    wasm.pstack.restore(stack);
  }
}
