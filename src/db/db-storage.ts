/**
 * Where the database physically lives — the one answer the worker and the main thread share.
 *
 * itemGubbins opens SQLite on one of two OPFS-backed virtual file systems (issue #255):
 *
 *  - **`opfs`** — the primary (spec §2.2.1). The database *is* a plain OPFS file at
 *    {@link DB_FILENAME}, so anything holding a directory handle can read, replace or delete
 *    it. It needs a cross-origin-isolated context and, on WebKit, Safari 17+.
 *  - **`opfs-sahpool`** — the fallback for browsers that cannot register the primary. Its
 *    files live inside {@link SAHPOOL_DIRECTORY} under opaque names the VFS maps internally,
 *    so the database is **not** reachable by name: only the VFS itself can read or write it.
 *
 * Which one an origin uses is decided by **what is already on disk**, never by preference
 * alone — switching would leave a perfectly good database sitting in the other one, invisible
 * and quietly replaced by an empty one. {@link detectDbStorageLayout} is that single rule, and
 * both sides call it so they cannot disagree about where the bytes are.
 *
 * Deliberately imports only leaf modules: the main thread reaches for these on the crash screen
 * and must never pull the SQLite WASM glue in for the sake of a path (issue #165). Everything
 * here is plain File System Access API.
 */
import { findFile, isNotFound, moveFile, removeFile } from '@/lib/opfs-move';
import { DB_FILENAME } from './db-file';
import { DbError } from './errors';
import { PoolUnreadableError, readPoolFiles } from './sahpool-files';
import { isSameDatabase, isSqliteFile } from './sqlite-header';

/** The primary VFS name as registered by sqlite-wasm (spec §2.2.1). */
export const OPFS_VFS = 'opfs';

/** The fallback VFS name as registered by `installOpfsSAHPoolVfs` (issue #255). */
export const SAHPOOL_VFS = 'opfs-sahpool';

/**
 * The OPFS directory the SAHPool VFS keeps its files in.
 *
 * Named for itemGubbins rather than left at the library default (`.opfs-sahpool`) so the presence
 * of the directory means *our* pool: the VFS treats every file inside as its own to rewrite or
 * delete, and {@link detectDbStorageLayout} treats it as proof of where this origin's database
 * lives. Neither should ever be decided by a directory some other engine on the same origin
 * created. Changing this name orphans existing pool databases — don't.
 */
export const SAHPOOL_DIRECTORY = '.itemgubbins-sahpool';

/**
 * The names the app used before it was renamed from Gubbins. A database found under one of them is
 * adopted at boot (see `legacy-database.ts`), so it counts as this origin's database until then.
 */
export const LEGACY_DB_BASENAME = 'gubbins.sqlite3';
export const LEGACY_SAHPOOL_DIRECTORY = '.gubbins-sahpool';
/** The path of the old database inside that pool. */
export const FORMER_POOL_FILENAME = `/${LEGACY_DB_BASENAME}`;

/** {@link DB_FILENAME} without its leading slash — the OPFS entry name. */
export const DB_BASENAME = DB_FILENAME.replace(/^\//, '');

/**
 * Where a restored database waits, whole, until it has taken the place of the one it replaces. The name
 * is given only to a complete file, so from that moment the restore is certain: a start that finds one
 * finishes it. Until then the previous database and its journal are untouched.
 *
 * To write over the database in place is not safe. A tab that is closed part-way leaves a mixture of the
 * two, and one that is closed just after leaves the previous journal to be applied to the new file.
 */
export const RESTORED_FILENAME = `${DB_FILENAME}.restored`;
export const RESTORED_BASENAME = `${DB_BASENAME}.restored`;

/** The empty file that stands in for the lock where the browser gives none: see {@link withRestoreLock}. */
const LOCK_BASENAME = `${DB_BASENAME}.lock`;

/**
 * The journal/WAL sidecar files SQLite keeps beside the database. Shared so every path that
 * replaces or purges the database can never disagree about what counts as a sidecar.
 */
export const DB_SIDECAR_SUFFIXES = ['-journal', '-wal', '-shm'] as const;

/**
 * Which store this origin's database lives in — or `none` when it has none yet.
 *
 * `none` is not "no VFS": it means nothing is on disk to be preserved, so the choice is still
 * open and belongs to whichever side can see what the browser supports (the worker).
 */
export type DbStorageLayout = 'opfs' | 'sahpool' | 'none';

/** A database file, and the journal that belongs to it. */
export interface DatabaseFiles {
  readonly file: Blob;
  /**
   * Left by a transaction that was cut off part-way. Without it the file may be torn, so a copy of the
   * file alone is not a copy of the database. Only SQLite can apply it.
   */
  readonly journal: Blob | null;
}

/** `former` while the database is still under the name it had before the rename, and so to be adopted. */
export type DatabaseBuild = 'current' | 'former';

/**
 * What a start is to do, as {@link DatabaseBuild} with one more answer. `lost` means that this build had a
 * database and has none now, and that an old copy of the app has one of its own. To adopt that one would
 * hide the loss, so the start makes a new database, reports the loss, and leaves the other as it is.
 */
export type StartPlan = DatabaseBuild | 'lost' | null;

/** The one database that holds the user's data: see {@link locateDatabase}. */
export interface DatabaseLocation {
  /**
   * `unknown` when the pool of this build was found and cannot be read. It may hold the database, or be
   * empty beside one of the former build. So it can stop a decision, and never be the reason for one.
   */
  readonly build: DatabaseBuild | 'unknown';
  readonly store: 'opfs' | 'sahpool';
  /** Read it as it is stored. Rejects when it is there and cannot be read. */
  readonly read: () => Promise<DatabaseFiles>;
}

/** The files in a pool, by the path SQLite knows them under. `null` when there is no such pool. */
export type PoolReader = () => Promise<ReadonlyMap<string, Blob> | null>;

/**
 * Find the database that holds the user's data, or `null` when this origin has none.
 *
 * **The only place that decides this.** The start, the adoption, a rescue copy, a restore point and the
 * return of photos to the former build all ask here, because any two that disagree lose data: one
 * saves or replaces a database that is not the one the other opens.
 *
 *  - An empty file is not a database. A `create` that failed, or a first run that was cut off, leaves one.
 *  - A plain file wins over the pool: an origin that once ran on the primary VFS keeps running on it,
 *    even if a pool was left behind by a spell without isolation.
 *  - A database under the current name, in **either** store, wins over one under the former name. An old
 *    copy of the app can still be opened after the user's data moved here, and it then makes a new and
 *    empty database of its own. That one must never hide the real one.
 *  - A restored database that is not in its place yet wins over the one that it replaces. A file of that
 *    name that is not a database does not.
 *
 * A pool of this build that was found and cannot be read counts, because it may be the one in use. Its
 * build is `unknown`, and {@link DatabaseLocation.read} rejects. Every other failure is an error here: a storage root that the
 * browser did not give says nothing about what is stored.
 *
 * `currentPool` lets a worker that holds the pool open read it through its own handles.
 *
 * A plain file can go to another name while it is looked at, because this takes no lock. Then it looks again.
 */
export async function locateDatabase(
  currentPool: PoolReader = () => readPoolFiles(SAHPOOL_DIRECTORY),
): Promise<DatabaseLocation | null> {
  for (let tries = 1; ; tries += 1) {
    try {
      return await locateOnce(currentPool);
    } catch (error) {
      if (!isNotFound(error) || tries === 3) throw error;
    }
  }
}

async function locateOnce(currentPool: PoolReader): Promise<DatabaseLocation | null> {
  const restored = await readRootFile(RESTORED_BASENAME);
  const current =
    (restored && (await isDatabaseFile(restored)) && (await plain('current', RESTORED_BASENAME))) ||
    (await plain('current', DB_BASENAME));
  if (current) return current;
  try {
    const files = await currentPool();
    const found =
      ((await isDatabaseFile(files?.get(RESTORED_FILENAME))) &&
        pooled('current', RESTORED_FILENAME, files)) ||
      pooled('current', DB_FILENAME, files);
    if (found) return found;
  } catch (error) {
    // Only a pool that was found. When the browser does not give the storage root, nothing is known.
    if (!(error instanceof PoolUnreadableError)) throw error;
    return { build: 'unknown', store: 'sahpool', read: () => Promise.reject(error) };
  }
  return locateFormerDatabase();
}

/** Which build has a located database, or `null` for none. Throws when that is not known. */
export function buildOf(found: DatabaseLocation | null): DatabaseBuild | null {
  if (found?.build === 'unknown') throw new Error('The database store was found, but it cannot be read now.');
  return found?.build ?? null;
}

/**
 * The database under the name from before the rename, whether or not it is the one in use. Beside a current
 * one it is usually what an old copy of the app made for itself later. {@link locateDatabase} decides.
 */
export async function locateFormerDatabase(): Promise<DatabaseLocation | null> {
  return (
    (await plain('former', LEGACY_DB_BASENAME)) ??
    pooled('former', FORMER_POOL_FILENAME, await readPoolFiles(LEGACY_SAHPOOL_DIRECTORY))
  );
}

async function plain(build: DatabaseBuild, name: string): Promise<DatabaseLocation | null> {
  const file = await readRootFile(name);
  if (!file || file.size === 0) return null;
  const read = async () => ({ file, journal: orNull(await readRootFile(`${name}-journal`)) });
  return { build, store: 'opfs', read };
}

function pooled(
  build: DatabaseBuild,
  name: string,
  files: Awaited<ReturnType<PoolReader>>,
): DatabaseLocation | null {
  const file = files?.get(name);
  if (!file || file.size === 0) return null;
  const read = async () => ({ file, journal: orNull(files?.get(`${name}-journal`)) });
  return { build, store: 'sahpool', read };
}

/**
 * True when a restored file can take the place of the present database. It asks no more than whether it is
 * a database at all: the user can choose to restore a damaged one, when that is all they have.
 */
export async function isDatabaseFile(file: Blob | undefined): Promise<boolean> {
  return !!file && isSqliteFile(new Uint8Array(await file.slice(0, 100).arrayBuffer()));
}

/** Refuse to store anything else as a restored database, because {@link locateDatabase} would ignore it. */
export function assertDatabaseBytes(bytes: Uint8Array): void {
  if (!isSqliteFile(bytes)) throw new Error('The file to restore is not a SQLite database.');
}

const orNull = (journal: Blob | null | undefined) => (journal && journal.size > 0 ? journal : null);

/**
 * Decide which store this origin uses, from the file system alone: the one that holds its database, and
 * otherwise a pool that is already there.
 */
export async function detectDbStorageLayout(currentPool?: PoolReader): Promise<DbStorageLayout> {
  const found = await locateDatabase(currentPool);
  if (found) return found.store;
  return (await hasSahPoolStore()) ? 'sahpool' : 'none';
}

/** True when the SAHPool VFS has a store on this origin (whether or not it holds a database). */
export async function hasSahPoolStore(): Promise<boolean> {
  return (await hasDirectory(SAHPOOL_DIRECTORY)) || (await hasDirectory(LEGACY_SAHPOOL_DIRECTORY));
}

/**
 * True when the OPFS root holds a directory of this name. Only absence is `false`: a store that is
 * there and cannot be reached must not be taken for one that does not exist, because the app would
 * then start a new database beside it.
 */
async function hasDirectory(name: string): Promise<boolean> {
  const root = await opfsRoot();
  if (!root) return false;
  try {
    await root.getDirectoryHandle(name);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

/**
 * True when a database is still under the app's former name, and none is in use under the current one.
 *
 * It then still belongs to the old build. Throws when a store cannot be read.
 */
export async function hasUnadoptedDatabase(): Promise<boolean> {
  return buildOf(await locateDatabase()) === 'former';
}

/**
 * One file in the OPFS root, or `null` when it is not there.
 *
 * Only *absence* is benign. Anything else — a locked file, an I/O error — means a database is
 * there and could not be read, so the failure reaches the caller: a restore that swallowed it
 * would overwrite data no copy exists of (issue #198).
 *
 * A file that goes between the two steps is absent too. That is a restored database on its way to its
 * place, and whoever looks for it looks there next.
 */
export async function readRootFile(name: string): Promise<File | null> {
  const root = await opfsRoot();
  if (!root) return null;
  const handle = await findFile(root, name);
  try {
    return (await handle?.getFile()) ?? null;
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}

/** The outcome of {@link writePlainDatabaseFile} — see {@link PlainWriteResult.staleSidecar}. */
export interface PlainWriteResult {
  /**
   * The file of the previous database that could not be removed *after* the new bytes committed, if
   * any. Reported rather than thrown because the restore itself is certain: the caller must finish its
   * work, not unwind it (issue #203). The next start tries again, and opens nothing until it succeeds.
   */
  readonly staleSidecar: string | null;
  /** Why {@link staleSidecar} could not be removed, for the error the caller raises. */
  readonly cause: unknown;
}

/**
 * Replace the plain-OPFS database with raw SQLite bytes: see {@link RESTORED_FILENAME}.
 *
 * **Order matters (issue #203).** The new bytes commit *first*, under a name of their own. The previous
 * journal is the one thing that could repair the current database, so a write that fails (quota, a tab
 * closed mid-write, any OPFS error) must find it still there.
 *
 * The caller must have released the database connection beforehand, and must reload afterwards
 * so it is re-opened. Call it inside {@link withRestoreLock}.
 */
export async function writePlainDatabaseFile(bytes: Uint8Array): Promise<PlainWriteResult> {
  assertDatabaseBytes(bytes);
  const root = await navigator.storage.getDirectory();
  const handle = await root.getFileHandle(RESTORED_BASENAME, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(bytes as BufferSource);
    await writable.close();
  } catch (error) {
    // Discard the staged write instead of committing a partial file. Best-effort: the stream
    // may already be errored, and that must not mask the failure the caller needs to see.
    await writable.abort?.().catch(() => {});
    const stored = await handle.getFile().catch(() => null);
    if (stored?.size === 0) await removeFile(root, RESTORED_BASENAME).catch(() => {});
    // A failure can come after the file was committed. The next start opens it then, so it is restored.
    if (!stored || !(await holdsBytes(stored, bytes).catch(() => false))) throw error;
  }
  try {
    return await finishPlainRestore();
  } catch (error) {
    // The restore is certain from the moment that the file has its name, so this is not a failure of it.
    return { staleSidecar: DB_BASENAME, cause: error };
  }
}

const holdsBytes = async (file: Blob, bytes: Uint8Array) =>
  file.size === bytes.byteLength && isSameDatabase(new Uint8Array(await file.arrayBuffer()), bytes);

/**
 * Do one piece of work on the stored database at a time, in every tab and worker of this origin.
 *
 * A restore writes a new database, and a start finishes a restore that it finds, or adopts a former database.
 * Each step of the two is safe by itself, but together one puts the restored database in place, and the other
 * then replaces it there. So `work` is **the whole** of a restore or of a start, in either store, and what is
 * on disk must be located inside it. Nothing in `work` may ask for the lock again, because it would wait for
 * itself.
 *
 * A browser can refuse the lock itself, and the user can then choose to open the app without one (see
 * `tab-lock.ts`). So that does not stop the work: a file that is held open excludes the others too. Work that
 * has the lock holds the file as well, because another tab can be one that was refused.
 */
export async function withRestoreLock<T>(work: () => Promise<T>): Promise<T> {
  const locks = (globalThis.navigator as Navigator | undefined)?.locks;
  if (!locks) return withLockFile(work, { isAlone: false });
  let isStarted = false;
  try {
    return (await locks.request(RESTORE_LOCK, () => {
      isStarted = true;
      return withLockFile(work, { isAlone: true });
    })) as T;
  } catch (error) {
    if (isStarted) throw error;
    console.warn('[itemgubbins] the browser refused the lock on the database', error);
    return withLockFile(work, { isAlone: false });
  }
}

/** How long to wait for the lock file. A large database can take a while to be copied. */
const LOCK_TRIES = 300;
const LOCK_DELAY_MS = 100;

/** `isAlone` says that the browser gave its own lock to this work. */
interface LockFileOptions {
  readonly isAlone: boolean;
}

async function withLockFile<T>(work: () => Promise<T>, options: LockFileOptions): Promise<T> {
  const release = await takeLockFile(options);
  try {
    return await work();
  } finally {
    try {
      await release();
    } catch (error) {
      // What the work did is what counts.
      console.warn('[itemgubbins] the lock file of the database could not be closed', error);
    }
  }
}

/**
 * Hold the lock file open, and return how to let go of it. The browser also lets go when the tab or the worker
 * ends. The file stays, because a lock on a file that was removed excludes nobody.
 *
 * A browser that cannot make such a file does not stop the work. One that says that the file is in use does,
 * but not for ever when the work has the lock of the browser. The file is then mostly one that the browser did
 * not let go of, and that must not keep the user out.
 */
async function takeLockFile({ isAlone }: LockFileOptions): Promise<() => Promise<void> | void> {
  for (let tries = 1; ; tries += 1) {
    try {
      const root = await opfsRoot();
      if (!root) return () => {};
      const file = await root.getFileHandle(LOCK_BASENAME, { create: true });
      // Only a worker has the first. The two exclude each other.
      if (typeof file.createSyncAccessHandle === 'function') {
        const handle = await file.createSyncAccessHandle();
        return () => handle.close();
      }
      const stream = await file.createWritable(EXCLUSIVE);
      return () => stream.abort();
    } catch (error) {
      if (!isFileInUse(error) || (isAlone && tries === LOCK_TRIES)) {
        console.warn('[itemgubbins] the database is used without the lock file', error);
        return () => {};
      }
      if (tries === LOCK_TRIES) {
        throw new DbError('MULTI_TAB_LOCKED', 'Another itemGubbins tab is at work on the database.', {
          cause: error,
        });
      }
      await new Promise((resolve) => setTimeout(resolve, LOCK_DELAY_MS));
    }
  }
}

/** Without `mode`, two pages can have the file open, but not a page and a worker. It is not in lib.dom. */
const EXCLUSIVE = { keepExistingData: false, mode: 'exclusive' } as FileSystemCreateWritableOptions;

/** WebKit had the second name for it before it had the first. */
const isFileInUse = (error: unknown) =>
  ['NoModificationAllowedError', 'InvalidStateError'].includes(
    (error as { name?: string } | null)?.name ?? '',
  );

const RESTORE_LOCK = 'itemgubbins:db-restore';

/**
 * Put a restored database in its place, if one waits. It can be run again after a stop at any step. Call it
 * inside {@link withRestoreLock}.
 */
export async function finishPlainRestore(): Promise<PlainWriteResult> {
  const done = { staleSidecar: null, cause: undefined };
  const restored = await readRootFile(RESTORED_BASENAME);
  if (!restored) return done;
  const root = await navigator.storage.getDirectory();
  if (!(await isDatabaseFile(restored))) {
    // Mostly a write that was cut off before it committed anything. The previous database stays.
    await removeFile(root, RESTORED_BASENAME).catch(() => {});
    return done;
  }

  // The sidecars go first: beside the new database, SQLite would play them back over it.
  for (const name of DB_SIDECAR_SUFFIXES.map((suffix) => `${DB_BASENAME}${suffix}`)) {
    try {
      await removeFile(root, name);
    } catch (error) {
      return { staleSidecar: name, cause: error };
    }
  }
  try {
    await moveFile({ directory: root, name: RESTORED_BASENAME }, { directory: root, name: DB_BASENAME });
  } catch (error) {
    return { staleSidecar: DB_BASENAME, cause: error };
  }
  return done;
}

/**
 * Delete the plain-OPFS database and its sidecars, best-effort.
 *
 * Every entry is attempted independently: this backs the last-resort purge, which must make
 * progress on every front rather than stop at the first thing that was not there.
 */
export async function deletePlainDatabaseFiles(): Promise<void> {
  const root = await opfsRoot().catch(() => null);
  if (!root) return;
  // The old name goes too: a purge that left it behind would see it adopted on the next boot.
  for (const name of [RESTORED_BASENAME, DB_BASENAME, LEGACY_DB_BASENAME, LOCK_BASENAME]) {
    for (const suffix of ['', ...DB_SIDECAR_SUFFIXES]) {
      try {
        await root.removeEntry(`${name}${suffix}`);
      } catch {
        // Not present, or held open — the caller has other passes at it.
      }
    }
  }
}

/** Delete the SAHPool store outright, best-effort — every file in it belongs to the VFS. */
export async function deleteSahPoolStore(): Promise<void> {
  const root = await opfsRoot().catch(() => null);
  if (!root) return;
  try {
    await root.removeEntry(SAHPOOL_DIRECTORY, { recursive: true });
  } catch {
    // Absent, or a sync access handle is still open on one of its files — the worker-side
    // wipe is the authoritative half of the purge; this is the backstop.
  }
  await deleteLegacySahPoolStore();
}

/** Delete the pool the app used under its former name, best-effort. This build never opens it. */
export async function deleteLegacySahPoolStore(): Promise<void> {
  try {
    await (await opfsRoot())?.removeEntry(LEGACY_SAHPOOL_DIRECTORY, { recursive: true });
  } catch {
    // Absent, or a tab of the old build has it open.
  }
}

/**
 * The OPFS root, or `null` in a browser that has no OPFS. A browser that has it and does not give it now is
 * an error: to call that "nothing is stored" would let a restore replace a database without a copy.
 */
async function opfsRoot(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator.storage?.getDirectory !== 'function') return null;
  return navigator.storage.getDirectory();
}
