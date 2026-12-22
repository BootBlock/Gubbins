/**
 * Reading and replacing the files of an `opfs-sahpool` store **without installing the VFS**.
 *
 * Installing it is not a safe way to look at a store: when one file cannot be opened, the library
 * deletes the whole store as it gives up. This reads the same files through the plain File System
 * Access API, which changes nothing and works on the main thread too.
 *
 * The layout is that of `@sqlite.org/sqlite-wasm`, and it is stable by the library's own promise:
 * changing it would orphan every existing database. Each file in `.opaque` is one slot. Its first
 * 4096 bytes are a header (a NUL-padded path of 512 bytes, big-endian `SQLITE_OPEN_*` flags, and a
 * digest of both), and the stored file follows. `sqlite-bootstrap.pool.test.ts` reads stores that
 * the real library wrote, so a change to the layout fails there.
 */
import { isNotFound } from '@/lib/opfs-move';
import { inspectSqliteHeader } from './sqlite-header';

/** The directory inside a pool that holds its files. */
export const SLOT_DIRECTORY = '.opaque';
const PATH_BYTES = 512;
const DIGEST_OFFSET = PATH_BYTES + 4;
const HEADER_BYTES = DIGEST_OFFSET + 8;
const DATA_OFFSET = 4096;

/**
 * How many files the SAHPool VFS keeps open. One database needs slots for itself, its rollback
 * journal and a temp file; the library's guidance is "at least twice the number of expected
 * database files… may need to be higher than three times". Eight is that, with room for the
 * database that a restore sets aside until the new one is in its place — and eight open handles
 * cost nothing.
 */
export const SAHPOOL_CAPACITY = 8;

const MAIN_DB_FLAG = 0x100;
/** `SQLITE_OPEN_MAIN_DB | MAIN_JOURNAL | SUPER_JOURNAL | WAL`: the kinds of file a pool keeps. */
const PERSISTENT_FLAGS = MAIN_DB_FLAG | 0x800 | 0x4000 | 0x80000;
const DELETE_ON_CLOSE_FLAG = 0x8;
/** `SQLITE_OPEN_MEMORY`, which the library reuses to say that the digest is a real one. */
const DIGEST_FLAG = 0x80;

/**
 * The files a pool stores, by the path SQLite knows them under. `null` when there is no such pool.
 *
 * A slot that is empty, or whose header is not valid, is not listed, except for a file that lost its name
 * and has a mark: see {@link markPoolFile}. A file that cannot be *read* is an error, because it may be the
 * database.
 */
export async function readPoolFiles(directoryName: string): Promise<ReadonlyMap<string, Blob> | null> {
  const slots = await listSlots(directoryName);
  if (!slots) return null;
  const files = slotsInUse(slots);
  for (const [path, slot] of await inFoundPool(() => markedSlots(slots))) files.set(path, slot);
  return new Map([...files].map(([path, slot]) => [path, slot.file.slice(DATA_OFFSET)]));
}

/** One file of a pool. `path` is null when it holds nothing. */
interface PoolSlot {
  readonly handle: FileSystemFileHandle;
  readonly file: File;
  readonly path: string | null;
}

/**
 * The slot that counts for each path. Two slots never have one path, unless a build that could leave them so
 * was here. Then it is the one that was written last. But a journal belongs to the slot that the library had
 * open, which is the one that it lists last, whatever the clock says.
 */
function slotsInUse(slots: readonly PoolSlot[]): Map<string, PoolSlot> {
  const journals = new Set(slots.filter(({ file }) => file.size > DATA_OFFSET).map(({ path }) => path));
  const inUse = new Map<string, PoolSlot>();
  for (const slot of slots) {
    if (slot.path === null) continue;
    const isLater = slot.file.lastModified >= (inUse.get(slot.path)?.file.lastModified ?? 0);
    if (isLater || journals.has(`${slot.path}-journal`)) inUse.set(slot.path, slot);
  }
  return inUse;
}

/** How a mark ends, after the path that it is for: with the size and the SHA-256 of the file. */
const MARK = /\.mark-(\d+)-([0-9a-f]{64})$/;

const markOf = async (path: string, bytes: Uint8Array) =>
  `${path}.mark-${bytes.byteLength}-${await sha256(bytes)}`;

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** The files that lost their name, by the name that a mark keeps for them. A name that is in use needs none. */
async function markedSlots(slots: readonly PoolSlot[]): Promise<Map<string, PoolSlot>> {
  const names = new Set(slots.map(({ path }) => path));
  const found = new Map<string, PoolSlot>();
  for (const mark of names) {
    const [end, size, digest] = mark?.match(MARK) ?? [];
    const path = end && mark!.slice(0, -end.length);
    if (!path || names.has(path)) continue;
    for (const slot of slots) {
      if (slot.path !== null || slot.file.size !== DATA_OFFSET + Number(size)) continue;
      const bytes = new Uint8Array(await slot.file.slice(DATA_OFFSET).arrayBuffer());
      if ((await sha256(bytes)) === digest) found.set(path, slot);
    }
  }
  return found;
}

/**
 * A pool that is there and cannot be read: something has it open, or the device failed for a moment. It is
 * never thrown for a pool that was not found, nor when the browser did not give the storage root.
 */
export class PoolUnreadableError extends Error {
  constructor(cause: unknown) {
    super(`The database store cannot be read. (${String(cause)})`, { cause });
    this.name = 'PoolUnreadableError';
  }
}

/** Run `read` on a pool that was found, so that its failure cannot be taken for a store that is absent. */
async function inFoundPool<T>(read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (error) {
    throw error instanceof PoolUnreadableError ? error : new PoolUnreadableError(error);
  }
}

async function slotDirectory(directoryName: string): Promise<FileSystemDirectoryHandle | null> {
  const root = await navigator.storage.getDirectory();
  let pool: FileSystemDirectoryHandle;
  try {
    pool = await root.getDirectoryHandle(directoryName);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
  return inFoundPool(async () => {
    try {
      return await pool.getDirectoryHandle(SLOT_DIRECTORY);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
  });
}

async function listSlots(directoryName: string): Promise<PoolSlot[] | null> {
  const directory = await slotDirectory(directoryName);
  if (!directory) return null;
  return inFoundPool(async () => {
    const slots: PoolSlot[] = [];
    // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
    const entries = (
      directory as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
    ).entries();
    for await (const [, entry] of entries) {
      if (entry.kind !== 'file') continue;
      const handle = entry as FileSystemFileHandle;
      const file = await handle.getFile();
      const path = pathOf(new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer()));
      slots.push({ handle, file, path });
    }
    return slots;
  });
}

/** True when the pool has slots, whether or not they hold anything. */
export async function hasPoolSlots(directoryName: string): Promise<boolean> {
  return ((await listSlots(directoryName))?.length ?? 0) > 0;
}

/*
 * The changes below go straight to the files, because the library cannot rename one, and because it
 * forgets a name in memory even when it could not remove that name from the device. They need a worker,
 * and nothing may hold the pool open (see `releaseSahPool`). Each one takes effect in a single write of a
 * header. A stop during that write can leave a header that is neither, and such a file has no name. So a
 * new name for the only copy of something is the last resort: see `finishPoolRestore`.
 */

/** Open one slot, do something with it, and make sure that it is on the device. */
async function changeSlot(slot: FileSystemFileHandle, change: (file: FileSystemSyncAccessHandle) => void) {
  const access = await slot.createSyncAccessHandle();
  try {
    change(access);
    access.flush();
  } finally {
    access.close();
  }
}

function writeAll(access: FileSystemSyncAccessHandle, bytes: Uint8Array, at: number): void {
  if (access.write(bytes as BufferSource, { at }) !== bytes.byteLength) {
    throw new Error('The database could not be written. The device may be full.');
  }
}

/** Name what a slot holds, and make sure that the device has the name. */
function writeName(access: FileSystemSyncAccessHandle, header: Uint8Array, path: string): void {
  writeAll(access, header, 0);
  access.flush();
  const stored = new Uint8Array(HEADER_BYTES);
  access.read(stored, { at: 0 });
  if (pathOf(stored) !== path) throw new Error('The name of the database was not stored.');
}

/** Give up what a slot holds. The slot stays, for the pool to use again. */
function clearSlot(access: FileSystemSyncAccessHandle): void {
  writeAll(access, new Uint8Array(HEADER_BYTES), 0);
  access.truncate(DATA_OFFSET);
}

/**
 * Store a database in the pool under a name that is not in use. It has the name only when all of it is on
 * the device and was read back, so a failure or a stop leaves the pool without it.
 */
export async function addPoolFile(directoryName: string, path: string, bytes: Uint8Array): Promise<void> {
  // First, so that the database has a slot for its journal once it is in use. A pool can be short of
  // slots when the device was full as it was made, and then every later write would fail.
  await ensurePoolSlots(directoryName);
  const slots = await listSlots(directoryName);
  if (!slots) throw new Error('There is no database store to write to.');
  if (slots.some((slot) => slot.path === path)) throw new Error(`The database store already has ${path}.`);
  const slot = slots.find((each) => each.path === null)?.handle;
  if (!slot) throw new Error('The database store has no room for another file.');

  await changeSlot(slot, (access) => {
    try {
      clearSlot(access);
      writeAll(access, bytes, DATA_OFFSET);
      access.flush();
      const stored = new Uint8Array(bytes.byteLength);
      access.read(stored, { at: DATA_OFFSET });
      if (!stored.every((byte, at) => byte === bytes[at])) {
        throw new Error('The copy of your database does not match the original.');
      }
      writeName(access, headerOf(path), path);
    } catch (error) {
      // Give the space back. If even that fails, the name can be there, and then it is for all of the file.
      try {
        clearSlot(access);
        // The name can be on the device although its flush failed, and a power cut would bring it back.
        access.flush();
      } catch {
        // The first failure is the one to report.
      }
      throw error;
    }
  });
}

/**
 * Say on the device which file is to have the name `path`, before anything can take the name of that file
 * away. A file that has no name, and that is exactly this one, then counts as the file at `path`.
 *
 * The mark is an empty file, and its own path has all of it. So it takes no room in a pool that has its slots,
 * and it is there whole or not at all. It means nothing while a file has the name, or once the file changed.
 */
export async function markPoolFile(directoryName: string, path: string, bytes: Uint8Array): Promise<void> {
  const mark = await markOf(path, bytes);
  if ((await listSlots(directoryName))?.some((slot) => slot.path === mark)) return;
  await addPoolFile(directoryName, mark, new Uint8Array());
}

/** Remove each mark for `path`. */
export async function clearPoolMarks(directoryName: string, path: string): Promise<void> {
  for (const slot of (await listSlots(directoryName)) ?? []) {
    if (slot.path?.replace(MARK, '') === path && slot.path !== path) await changeSlot(slot.handle, clearSlot);
  }
}

/** Give `path` to the file that lost it, if a mark says which one that is. Return whether there was one. */
export async function nameMarkedFile(directoryName: string, path: string): Promise<boolean> {
  const slot = (await markedSlots((await listSlots(directoryName)) ?? [])).get(path);
  if (!slot) return false;
  await changeSlot(slot.handle, (access) => writeName(access, headerOf(path), path));
  return true;
}

/**
 * Give a stored file another name, which must not be in use. A failure puts the first name back. A stop can
 * leave it without a name: {@link markPoolFile} is for that.
 */
export async function renamePoolFile(directoryName: string, from: string, to: string): Promise<void> {
  const slots = (await listSlots(directoryName)) ?? [];
  if (slots.some((slot) => slot.path === to)) throw new Error(`The database store still has ${to}.`);
  const slot = slots.find((each) => each.path === from);
  if (!slot) throw new Error(`The database store has no ${from}.`);
  await changeSlot(slot.handle, (access) => {
    const before = new Uint8Array(HEADER_BYTES);
    access.read(before, { at: 0 });
    try {
      // The kind of file stays as the library stored it.
      writeName(access, headerOf(to, new DataView(before.buffer).getUint32(PATH_BYTES)), to);
    } catch (error) {
      try {
        writeAll(access, before, 0);
        access.flush();
      } catch {
        // The first failure is the one to report.
      }
      throw error;
    }
  });
}

/**
 * Make the slots that a pool is short of. Nothing may hold the pool open. It does nothing where there is no
 * pool, because only the library makes one.
 */
export async function ensurePoolSlots(directoryName: string, capacity = SAHPOOL_CAPACITY): Promise<void> {
  const directory = await slotDirectory(directoryName);
  const slots = await listSlots(directoryName);
  if (!directory || !slots) return;
  for (let count = slots.length; count < capacity; count += 1) {
    const name = crypto.randomUUID();
    const slot = await directory.getFileHandle(name, { create: true });
    try {
      await changeSlot(slot, clearSlot);
    } catch (error) {
      // An empty file is no slot, and the library would try to make it one each time that it opens the pool.
      await directory.removeEntry(name).catch(() => {});
      throw error;
    }
  }
}

/**
 * Leave one slot for each path: see {@link slotsInUse}. The library opens the slot that it lists last, which
 * can be another one. Nothing may hold the pool open.
 *
 * It throws only when the library would then open the wrong one. A leftover does no harm by itself.
 */
export async function clearDuplicateSlots(directoryName: string): Promise<void> {
  const slots = (await listSlots(directoryName)) ?? [];
  const inUse = slotsInUse(slots);
  const listedLast = new Map(slots.map((slot) => [slot.path, slot]));
  for (const slot of slots) {
    if (slot.path === null || inUse.get(slot.path) === slot) continue;
    try {
      await changeSlot(slot.handle, clearSlot);
    } catch (error) {
      if (listedLast.get(slot.path) !== inUse.get(slot.path)) throw error;
      console.warn('[itemgubbins] a file that is not in use could not be removed from the store', error);
    }
  }
}

/**
 * Give `path` to a database that lost its name, and return whether there was one. Call it only when the pool
 * has no database with a name, and before the library opens the pool, because it discards such a file.
 *
 * A file that is not complete is not taken. The one that was written last comes first.
 */
export async function nameLostDatabase(directoryName: string, path: string): Promise<boolean> {
  const nameless = ((await listSlots(directoryName)) ?? [])
    .filter((slot) => slot.path === null && slot.file.size > DATA_OFFSET)
    .sort((a, b) => b.file.lastModified - a.file.lastModified);
  for (const { file, handle } of nameless) {
    const bytes = new Uint8Array(await file.slice(DATA_OFFSET).arrayBuffer());
    if (!inspectSqliteHeader(bytes).ok) continue;
    await changeSlot(handle, (access) => writeName(access, headerOf(path), path));
    return true;
  }
  return false;
}

/** Remove every file of this name from the pool. One that is not there is not an error. */
export async function removePoolFile(directoryName: string, path: string): Promise<void> {
  for (const slot of (await listSlots(directoryName)) ?? []) {
    if (slot.path === path) await changeSlot(slot.handle, clearSlot);
  }
}

/**
 * Delete a stored file, and its slot with it, from a pool that no build is to use again. It goes in one step,
 * and needs no worker. It throws while something has the file open, and then all of the file is there.
 */
export async function deletePoolFile(directoryName: string, path: string): Promise<void> {
  const directory = await slotDirectory(directoryName);
  for (const slot of (await listSlots(directoryName)) ?? []) {
    if (slot.path === path) await directory?.removeEntry(slot.handle.name);
  }
}

/** The header of a slot that holds a database under this path. {@link pathOf} is its inverse. */
function headerOf(path: string, kind = MAIN_DB_FLAG): Uint8Array {
  const header = new Uint8Array(HEADER_BYTES);
  const name = new TextEncoder().encode(path);
  if (name.byteLength >= PATH_BYTES) throw new Error('The name of the database is too long.');
  header.set(name);
  const view = new DataView(header.buffer);
  const flags = kind | DIGEST_FLAG;
  view.setUint32(PATH_BYTES, flags);
  const [first, second] = digestOf(header.subarray(0, DIGEST_OFFSET), flags);
  view.setUint32(DIGEST_OFFSET, first, true);
  view.setUint32(DIGEST_OFFSET + 4, second, true);
  return header;
}

/** The path a slot's header gives, or `null` when the slot holds no file. */
function pathOf(header: Uint8Array): string | null {
  if (header.byteLength < HEADER_BYTES || header[0] === 0) return null;
  const view = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const flags = view.getUint32(PATH_BYTES);
  if ((flags & DELETE_ON_CLOSE_FLAG) !== 0 || (flags & PERSISTENT_FLAGS) === 0) return null;

  const [first, second] = digestOf(header.subarray(0, DIGEST_OFFSET), flags);
  if (view.getUint32(DIGEST_OFFSET, true) !== first) return null;
  if (view.getUint32(DIGEST_OFFSET + 4, true) !== second) return null;
  return new TextDecoder().decode(header.subarray(0, header.indexOf(0)));
}

/** The library's own check value. Releases before it had one stored zeros. */
function digestOf(bytes: Uint8Array, flags: number): readonly [number, number] {
  if ((flags & DIGEST_FLAG) === 0) return [0, 0];
  let first = 0xdeadbeef;
  let second = 0x41c6ce57;
  for (const byte of bytes) {
    first = Math.imul(first ^ byte, 2654435761);
    second = Math.imul(second ^ byte, 104729);
  }
  return [first >>> 0, second >>> 0];
}
