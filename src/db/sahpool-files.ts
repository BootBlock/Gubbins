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

/** The directory inside a pool that holds its files. */
export const SLOT_DIRECTORY = '.opaque';
const PATH_BYTES = 512;
const DIGEST_OFFSET = PATH_BYTES + 4;
const HEADER_BYTES = DIGEST_OFFSET + 8;
const DATA_OFFSET = 4096;

const MAIN_DB_FLAG = 0x100;
/** `SQLITE_OPEN_MAIN_DB | MAIN_JOURNAL | SUPER_JOURNAL | WAL`: the kinds of file a pool keeps. */
const PERSISTENT_FLAGS = MAIN_DB_FLAG | 0x800 | 0x4000 | 0x80000;
const DELETE_ON_CLOSE_FLAG = 0x8;
/** `SQLITE_OPEN_MEMORY`, which the library reuses to say that the digest is a real one. */
const DIGEST_FLAG = 0x80;

/**
 * The files a pool stores, by the path SQLite knows them under. `null` when there is no such pool.
 *
 * A slot that is empty, or whose header is not valid, is not listed. A file that cannot be *read* is
 * an error, because it may be the database.
 */
export async function readPoolFiles(directoryName: string): Promise<ReadonlyMap<string, Blob> | null> {
  const slots = await listSlots(directoryName);
  if (!slots) return null;
  const files = new Map<string, File>();
  for (const { path, file } of slots) {
    // Two slots never have one name, unless a build that could leave them so was here. Then the later one
    // is the one that was in use.
    if (path !== null && file.lastModified >= (files.get(path)?.lastModified ?? 0)) files.set(path, file);
  }
  return new Map([...files].map(([path, file]) => [path, file.slice(DATA_OFFSET)]));
}

/** One file of a pool. `path` is null when it holds nothing. */
interface PoolSlot {
  readonly handle: FileSystemFileHandle;
  readonly file: File;
  readonly path: string | null;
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
 * header, so a stop at any moment leaves the pool as it was before, or as it is after.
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
  const directory = await slotDirectory(directoryName);
  const slots = await listSlots(directoryName);
  if (!directory || !slots) throw new Error('There is no database store to write to.');
  if (slots.some((slot) => slot.path === path)) throw new Error(`The database store already has ${path}.`);
  const slot =
    slots.find((each) => each.path === null)?.handle ??
    (await directory.getFileHandle(crypto.randomUUID(), { create: true }));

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
      writeAll(access, headerOf(path), 0);
      access.flush();
    } catch (error) {
      // Give the space back. If even that fails, the name was not written, or was written for all of it.
      try {
        clearSlot(access);
      } catch {
        // The first failure is the one to report.
      }
      throw error;
    }
  });
}

/** Give a stored file another name, which must not be in use. */
export async function renamePoolFile(directoryName: string, from: string, to: string): Promise<void> {
  const slots = (await listSlots(directoryName)) ?? [];
  if (slots.some((slot) => slot.path === to)) throw new Error(`The database store still has ${to}.`);
  const slot = slots.find((each) => each.path === from);
  if (!slot) throw new Error(`The database store has no ${from}.`);
  await changeSlot(slot.handle, (access) => writeAll(access, headerOf(to), 0));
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
function headerOf(path: string): Uint8Array {
  const header = new Uint8Array(HEADER_BYTES);
  const name = new TextEncoder().encode(path);
  if (name.byteLength >= PATH_BYTES) throw new Error('The name of the database is too long.');
  header.set(name);
  const view = new DataView(header.buffer);
  const flags = MAIN_DB_FLAG | DIGEST_FLAG;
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
