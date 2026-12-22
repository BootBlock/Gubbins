/**
 * Moving the full-resolution photos out of the directory that the app shared with its former build.
 *
 * Before the rename from Gubbins, the photos were in `images`. An old copy of the app can still be
 * opened after the database moved to this build. It then starts with a new and empty database, and
 * its automatic sweep deletes every file in `images` that its own database does not mention: all of
 * them. So this build keeps its photos in another directory, and takes the old ones with it.
 *
 * The path stored for each photo does not change. Only its last part, the file name, is ever used.
 */
import { findFile, isNotFound, moveFile, removeFile } from '@/lib/opfs-move';
import {
  IMAGES_DIRECTORY,
  LEGACY_IMAGES_DIRECTORY,
  isFormerPhoto,
  readFormerPhotos,
  recordFormerPhotos,
} from './image-directories';

/** What must still happen once it is known whether the database was adopted too. */
export interface ImageAdoption {
  /**
   * Record that it is done. Call this only once the database has opened: until then the old build may
   * still be the one in use, and may add photos. After it, `images` belongs to whatever an old copy of
   * the app keeps there, except for the photos that could not be moved.
   */
  complete(): void;
  /** Give the photos back. Call this when the database stays with the old build, which needs them. */
  undo(): Promise<void>;
}

/**
 * Move every photo out of the directory that is shared with the former build.
 *
 * A photo that cannot be moved stays where it is, and the next start tries again. It is not a reason
 * to refuse to start, and `opfs-images.ts` finds it in either place. The app must hold the tab lock.
 */
export async function adoptLegacyImages(storage: Storage = localStorage): Promise<ImageAdoption> {
  const nothing: ImageAdoption = { complete: () => {}, undo: async () => {} };
  let notMoved: readonly string[];
  try {
    const former = readFormerPhotos(() => storage);
    if (former !== 'all' && former.size === 0) return nothing;
    notMoved = await moveImages(LEGACY_IMAGES_DIRECTORY, IMAGES_DIRECTORY, (name) =>
      isFormerPhoto(former, name),
    );
  } catch (error) {
    // The directory cannot even be listed. Nothing is recorded, so all of it is tried again.
    console.warn('[itemgubbins] could not read the former image directory', error);
    return nothing;
  }
  return {
    complete() {
      try {
        recordFormerPhotos(notMoved, storage);
      } catch {
        // Site data is full. The next start looks again, and finds nothing left to move.
      }
    },
    async undo() {
      try {
        // Without a database here, every photo here belongs to the one that stays with the old build.
        await moveImages(IMAGES_DIRECTORY, LEGACY_IMAGES_DIRECTORY, () => true);
      } catch (error) {
        console.warn('[itemgubbins] could not give the photos back to the former build', error);
      }
    },
  };
}

/** Move the photos that `includes` names, and return the names of those that did not move. */
async function moveImages(
  from: string,
  to: string,
  includes: (name: string) => boolean,
): Promise<readonly string[]> {
  const root = await navigator.storage.getDirectory();
  let source: FileSystemDirectoryHandle;
  try {
    source = await root.getDirectoryHandle(from);
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }

  // Listed first, because moving a file changes the directory that is being listed.
  const names: string[] = [];
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  const entries = (source as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [name, handle] of entries) if (handle.kind === 'file' && includes(name)) names.push(name);

  const notMoved: string[] = [];
  if (names.length > 0) {
    const target = await root.getDirectoryHandle(to, { create: true });
    for (const name of names) {
      // One photo that fails must not stop the others.
      try {
        await moveImage(source, target, name);
      } catch (error) {
        console.warn(`[itemgubbins] could not move the photo ${name}`, error);
        notMoved.push(name);
      }
    }
  }
  // Not recursive, so it goes only if it is empty.
  await root.removeEntry(from).catch(() => {});
  return notMoved;
}

/**
 * Move one photo, unless the destination has it already.
 *
 * It has when a move by copy stopped before the original was removed, or when a backup was restored
 * since. A file there is always whole, or else empty, which is what a copy that was cut off leaves.
 */
async function moveImage(
  source: FileSystemDirectoryHandle,
  target: FileSystemDirectoryHandle,
  name: string,
): Promise<void> {
  const present = await (await findFile(target, name))?.getFile();
  if (present && present.size > 0) return await removeFile(source, name);
  await moveFile({ directory: source, name }, { directory: target, name });
}
