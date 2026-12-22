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
import { isNotFound, moveFile } from '@/lib/opfs-move';
import { IMAGES_DIRECTORY, LEGACY_IMAGES_DIRECTORY } from './image-directories';
import { FORMER_IMAGES_ADOPTED_KEY } from '@/lib/former-name';

/**
 * Move every photo, and return a function that records that it is done.
 *
 * Call that function only once the database has opened too. Until then the old build may still be the
 * one in use, and may add photos. After it, `images` belongs to whatever an old copy of the app keeps
 * there, and it is not touched again.
 *
 * A photo that cannot be moved stays where it is, and the next start tries again. It is not a reason
 * to refuse to start. The app must hold the tab lock.
 */
export async function adoptLegacyImages(storage: Storage = localStorage): Promise<() => void> {
  const nothing = () => {};
  try {
    if (storage.getItem(FORMER_IMAGES_ADOPTED_KEY) !== null) return nothing;
    await moveAllImages();
  } catch (error) {
    console.warn('[itemgubbins] could not move every photo from the former image directory', error);
    return nothing;
  }
  return () => {
    try {
      storage.setItem(FORMER_IMAGES_ADOPTED_KEY, '1');
    } catch {
      // Site data is full. The next start looks again, and finds nothing left to move.
    }
  };
}

async function moveAllImages(): Promise<void> {
  const root = await navigator.storage.getDirectory();
  let source: FileSystemDirectoryHandle;
  try {
    source = await root.getDirectoryHandle(LEGACY_IMAGES_DIRECTORY);
  } catch (error) {
    if (isNotFound(error)) return;
    throw error;
  }

  // Listed first, because moving a file changes the directory that is being listed.
  const names: string[] = [];
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  const entries = (source as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [name, handle] of entries) if (handle.kind === 'file') names.push(name);

  const target = await root.getDirectoryHandle(IMAGES_DIRECTORY, { create: true });
  const failures: unknown[] = [];
  for (const name of names) {
    // One photo that fails must not stop the others.
    await moveFile({ directory: source, name }, { directory: target, name }).catch((error: unknown) =>
      failures.push(error),
    );
  }
  if (failures.length > 0) throw new AggregateError(failures, `${failures.length} photos were not moved.`);
  // Not recursive, so it goes only if it is empty.
  await root.removeEntry(LEGACY_IMAGES_DIRECTORY).catch(() => {});
}
