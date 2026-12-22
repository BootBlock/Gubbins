/**
 * Reading the files of an `opfs-sahpool` store **without installing the VFS**.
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

/** `SQLITE_OPEN_MAIN_DB | MAIN_JOURNAL | SUPER_JOURNAL | WAL`: the kinds of file a pool keeps. */
const PERSISTENT_FLAGS = 0x100 | 0x800 | 0x4000 | 0x80000;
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
  const root = await navigator.storage.getDirectory();
  let slots: FileSystemDirectoryHandle;
  try {
    const pool = await root.getDirectoryHandle(directoryName);
    slots = await pool.getDirectoryHandle(SLOT_DIRECTORY);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }

  const files = new Map<string, Blob>();
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  const entries = (slots as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [, handle] of entries) {
    if (handle.kind !== 'file') continue;
    const slot = await (handle as FileSystemFileHandle).getFile();
    const path = pathOf(new Uint8Array(await slot.slice(0, HEADER_BYTES).arrayBuffer()));
    if (path !== null) files.set(path, slot.slice(DATA_OFFSET));
  }
  return files;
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
