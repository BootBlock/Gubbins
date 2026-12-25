/** Telling a database of this build that is back under its former name from one of an old copy of the app. */
import type { Sqlite3Static } from '@sqlite.org/sqlite-wasm';
import {
  IMAGES_DIRECTORY,
  LEGACY_IMAGES_DIRECTORY,
  imageFilenameOf,
} from '@/features/images/image-directories';
import { isNotFound } from '@/lib/opfs-move';
import { PHOTO_PATHS_SQL } from '../photo-paths';
import { withMemoryDatabase } from './memory-database';

/**
 * True when a former database names a photo that only this build has. The photos came here with the database,
 * so it is that one: a power cut can undo its new name, and leave the record that it had one.
 *
 * An old copy of the app keeps its photos in its own directory. A photo that is in both proves nothing.
 */
export async function namesPhotoOfThisBuild(sqlite3: Sqlite3Static, bytes: Uint8Array): Promise<boolean> {
  const [ours, theirs] = await Promise.all([filesIn(IMAGES_DIRECTORY), filesIn(LEGACY_IMAGES_DIRECTORY)]);
  const onlyOurs = new Set([...ours].filter((name) => !theirs.has(name)));
  if (onlyOurs.size === 0) return false;
  return withMemoryDatabase(sqlite3, { bytes, readOnly: true }, (db) =>
    db.selectValues(PHOTO_PATHS_SQL).some((path) => onlyOurs.has(imageFilenameOf(String(path)) ?? '')),
  );
}

/** The names of the files in a directory of the storage root. There are none when it does not exist. */
async function filesIn(directoryName: string): Promise<ReadonlySet<string>> {
  const names = new Set<string>();
  try {
    const directory = await (await navigator.storage.getDirectory()).getDirectoryHandle(directoryName);
    // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
    const entries = (
      directory as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }
    ).entries();
    for await (const [name, { kind }] of entries) if (kind === 'file') names.add(name);
  } catch (error) {
    if (!isNotFound(error)) throw error;
  }
  return names;
}
