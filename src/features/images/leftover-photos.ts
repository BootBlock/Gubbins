/**
 * The photos of an old copy of the app that still has a database of its own beside this one.
 *
 * It keeps them in the directory that this build took its own photos out of. A photo of this build can
 * still be there, because it could not be moved (see `image-directories.ts`). Nothing here deletes one of
 * those, and while it is not known which they are, nothing is deleted at all.
 */
import { isNotFound, removeFile } from '@/lib/opfs-move';
import {
  IMAGES_DIRECTORY,
  LEGACY_IMAGES_DIRECTORY,
  isFormerPhoto,
  readFormerPhotos,
  withPhotosInPlace,
} from './image-directories';
import type { OpfsImageFile } from './opfs-images';

export interface LeftoverPhotos {
  readonly photos: readonly OpfsImageFile[];
  /** False when one of them could not be read. */
  readonly complete: boolean;
  /** How many photos the old database names that have no file here. It can have had only their small versions. */
  readonly missing: number;
}

/**
 * Read the photos of the old app. One of this build is among them only when `named`, the file names that the
 * old database has, says that it is a photo of the old app as well, or when nobody knows whose it is.
 */
export function readLeftoverPhotos(named: ReadonlySet<string>): Promise<LeftoverPhotos> {
  return withPhotosInPlace(async () => {
    const directory = await directoryOf(LEGACY_IMAGES_DIRECTORY);
    const ours = readFormerPhotos();
    const photos: OpfsImageFile[] = [];
    /** The names that the old database has, less the photos that were found. */
    const missing = new Set(named);
    let complete = true;
    for await (const [name, handle] of entriesOf(directory)) {
      if (handle.kind !== 'file') continue;
      if (ours !== 'all' && isFormerPhoto(ours, name) && !named.has(name)) continue;
      try {
        const file = await (handle as FileSystemFileHandle).getFile();
        const bytes = new Uint8Array(await file.arrayBuffer());
        // An empty file is what a tab closed in the middle of a write leaves, and not a photo.
        if (bytes.byteLength === 0) continue;
        photos.push({ name, bytes });
        missing.delete(name);
      } catch (error) {
        console.warn(`[itemgubbins] could not read the photo ${name} of the old app`, error);
        complete = false;
        missing.delete(name);
      }
    }
    // One that this build has moved is not missing: the inventory here has it.
    if (missing.size > 0) {
      for await (const [name] of entriesOf(await directoryOf(IMAGES_DIRECTORY))) missing.delete(name);
    }
    return { photos, complete, missing: missing.size };
  });
}

/**
 * Delete photos of the old app, which were copied, and return the names of the ones that are still to be
 * deleted. A photo of this build stays, whatever `names` says.
 */
export function deleteLeftoverPhotos(names: Iterable<string>): Promise<readonly string[]> {
  return withPhotosInPlace(async () => {
    const ours = readFormerPhotos();
    const directory = await directoryOf(LEGACY_IMAGES_DIRECTORY);
    if (!directory) return [];
    // The next start can know whose they are.
    if (ours === 'all') return [...names];
    const left: string[] = [];
    for (const name of names) {
      if (isFormerPhoto(ours, name)) continue;
      await removeFile(directory, name).catch((error: unknown) => {
        console.warn(`[itemgubbins] could not delete the photo ${name} of the old app`, error);
        left.push(name);
      });
    }
    // Not recursive, so it goes only if it is empty.
    const root = await navigator.storage.getDirectory();
    await root.removeEntry(LEGACY_IMAGES_DIRECTORY).catch(() => {});
    return left;
  });
}

async function* entriesOf(
  directory: FileSystemDirectoryHandle | null,
): AsyncGenerator<[string, FileSystemHandle]> {
  if (!directory) return;
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  yield* (directory as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
}

async function directoryOf(name: string): Promise<FileSystemDirectoryHandle | null> {
  const root = await navigator.storage.getDirectory();
  try {
    return await root.getDirectoryHandle(name);
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
