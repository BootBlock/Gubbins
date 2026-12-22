/**
 * Databases in the WASM module's own in-memory file system: a way to run SQLite over some bytes
 * without going near the database that is stored on the device.
 */
import type { Database, Sqlite3Static, WasmPointer, sqlite3_vfs } from '@sqlite.org/sqlite-wasm';

/**
 * Open `bytes` as a database and give it to `read`, then discard it. A `journal` is put beside it, so
 * SQLite applies it exactly as it would after a crash. Opening is part of `read`'s failure: anything
 * that SQLite refuses reaches the caller.
 */
export function withMemoryDatabase<T>(
  sqlite3: Sqlite3Static,
  { bytes, journal, readOnly }: { bytes: Uint8Array; journal?: Uint8Array; readOnly: boolean },
  read: (db: Database) => T,
): T {
  // A new name each time, so that no earlier file can be the one that is opened.
  const path = `/itemgubbins-${crypto.randomUUID()}.sqlite3`;
  const journalPath = `${path}-journal`;
  let db: Database | null = null;
  try {
    sqlite3.capi.sqlite3_js_posix_create_file(path, bytes);
    if (journal) sqlite3.capi.sqlite3_js_posix_create_file(journalPath, journal);
    db = new sqlite3.oo1.DB(path, readOnly ? 'r' : 'w');
    return read(db);
  } finally {
    try {
      db?.close();
    } finally {
      for (const file of [path, journalPath]) deleteMemoryFile(sqlite3, file);
    }
  }
}

/** Free a file's memory, through the VFS that holds it. One that is not there is not an error. */
function deleteMemoryFile({ capi, wasm }: Sqlite3Static, path: string): void {
  const vfs = new capi.sqlite3_vfs(capi.sqlite3_vfs_find(null)) as sqlite3_vfs & { $xDelete: WasmPointer };
  const name = wasm.allocCString(path, false);
  try {
    wasm.functionEntry(vfs.$xDelete)?.(vfs.pointer, name, 0);
  } finally {
    wasm.dealloc(name);
    vfs.dispose();
  }
}

/**
 * The bytes of a database after its journal is applied.
 *
 * A journal that is left beside a database means that a transaction was cut off part-way, so the
 * database file alone may be torn. Throws when SQLite cannot apply it, or cannot read the database
 * that results: the caller must then keep the originals.
 *
 * It does not ask whether the result is free of faults. A database can have an old one that SQLite
 * reads past, and the user has worked with it until now. To refuse it here would lock them out.
 */
export function applyJournal(sqlite3: Sqlite3Static, bytes: Uint8Array, journal: Uint8Array): Uint8Array {
  return withMemoryDatabase(sqlite3, { bytes, journal, readOnly: false }, (db) => {
    // The first read is what makes SQLite look for a journal. This one needs no table to be readable.
    db.selectValue('PRAGMA user_version;');
    return sqlite3.capi.sqlite3_js_db_export(db.pointer!);
  });
}
