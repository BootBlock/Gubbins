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
import { listStoredPhotoPaths } from '@/db/client';
import { locateFormerDatabase } from '@/db/db-storage';
import { FORMER_KEY_PREFIX, FORMER_SWEEP_HELD } from '@/lib/former-name';
import { copyFile, findFile, isNotFound, moveFile, removeFile } from '@/lib/opfs-move';
import { LAST_ORPHAN_SWEEP_KEY } from '@/lib/storage-keys';
import {
  IMAGES_DIRECTORY,
  LEGACY_IMAGES_DIRECTORY,
  imageFilenameOf,
  isNoPhoto,
  readFormerPhotos,
  recordFormerPhotos,
  withPhotosInPlace,
  type FormerPhotos,
} from './image-directories';

/**
 * Move every photo out of the directory that is shared with the former build, record that, and return
 * the ones that are still there. Call this only while the database is the old build's, and just before it
 * is adopted. The app must hold the tab lock.
 *
 * A photo that cannot be moved stays where it is, to be tried again. It is not a reason to refuse to
 * start, and `opfs-images.ts` finds it in either place.
 */
export async function adoptLegacyImages(): Promise<FormerPhotos> {
  // An earlier start can have stopped before the database moved, and the old build was then used again.
  // What that start recorded would hide what was added since. So it goes before anything else happens.
  recordFormerPhotos('all');
  let left: FormerPhotos = 'all';
  try {
    left = await moveImages(LEGACY_IMAGES_DIRECTORY, IMAGES_DIRECTORY);
  } catch (error) {
    // The directory cannot even be listed. Once the database is open, it says which photos to look for.
    console.warn('[itemgubbins] could not read the former image directory', error);
  }
  recordFormerPhotos(left);
  return left;
}

/**
 * Take the photos that are still in the directory of the former build, once the database has opened, and
 * return the ones that remain. It can be called again at any time.
 *
 * Where nothing is recorded, the photos to take are the ones that the database names. Any other belongs
 * to an old copy of the app, which can be opened after the adoption.
 */
export function settleFormerPhotos(): Promise<FormerPhotos> {
  return withPhotosInPlace(async () => {
    let left = readFormerPhotos();
    // An old copy of the app can have erased the hold with its reminders. So it is there again before the
    // first photo moves, because the tab can be closed at any moment after that.
    const undoHold = isNoPhoto(left) ? null : tryToHoldFormerSweep();
    try {
      if (!isNoPhoto(left)) {
        const wanted = left;
        left = await moveImages(LEGACY_IMAGES_DIRECTORY, IMAGES_DIRECTORY, {
          names: async () => (wanted === 'all' ? await photosInDatabase() : wanted),
          // An old database that is still there names photos in that directory too.
          keepOriginals: await isFormerDatabasePresent(),
        });
      }
    } catch (error) {
      console.warn('[itemgubbins] could not read the former image directory', error);
    }
    keepRecordOf(left);
    if (isNoPhoto(left)) {
      // This gives back the time that an old copy of the app had there.
      undoHold?.();
      await removeEmptyDirectory(LEGACY_IMAGES_DIRECTORY);
    }
    return left;
  });
}

/** Forget photos that were deleted, so that nothing waits for them to move. Returns what remains. */
export function forgetFormerPhotos(names: ReadonlySet<string>): Promise<FormerPhotos> {
  return withPhotosInPlace(async () => {
    const recorded = readFormerPhotos();
    if (recorded === 'all') return recorded;
    const left = new Set([...recorded].filter((name) => !names.has(name)));
    if (left.size < recorded.size) keepRecordOf(left);
    return left;
  });
}

/** Record what is left, and hold the sweep of the old build back for as long as there is any. */
function keepRecordOf(left: FormerPhotos): void {
  recordFormerPhotos(left);
  if (isNoPhoto(left)) releaseFormerSweep();
  else tryToHoldFormerSweep();
}

/** As {@link holdBackFormerSweep}, once the database has moved. Then a failure is no reason to stop. */
function tryToHoldFormerSweep(): (() => void) | null {
  try {
    return holdBackFormerSweep();
  } catch (error) {
    // The next attempt to move the photos comes here again.
    console.warn('[itemgubbins] could not hold back the sweep of the former build', error);
    return null;
  }
}

const photosInDatabase = async (): Promise<ReadonlySet<string>> =>
  new Set((await listStoredPhotoPaths()).flatMap((path) => imageFilenameOf(path) ?? []));

/** When that cannot be said, it counts as present, because then nothing of it can be lost. */
export const isFormerDatabasePresent = (): Promise<boolean> =>
  locateFormerDatabase().then(
    (found) => found !== null,
    () => true,
  );

/** The time of its last sweep, as the build from before the rename keeps it. */
const FORMER_SWEEP_KEY = LAST_ORPHAN_SWEEP_KEY.replace(/^itemgubbins:/, FORMER_KEY_PREFIX);

/**
 * Hold back the sweep that an old copy of the app starts by itself, and return a function that undoes it.
 *
 * Once the database has moved, that sweep deletes each photo in its directory that its own, new database
 * does not name. So while one of ours is there, this must be done **before** the database moves. It throws
 * when it cannot be done. Two things in the old app get past it: a sweep that the user starts by hand, and
 * its Danger Zone item for drafts and reminders, which erases this value. The next start here holds it again.
 */
export function holdBackFormerSweep(): () => void {
  try {
    const previous = localStorage.getItem(FORMER_SWEEP_KEY);
    try {
      localStorage.setItem(FORMER_SWEEP_KEY, FORMER_SWEEP_HELD);
    } catch {
      // Site data is full. Our own last sweep is as long as this, and without it our next one is only early.
      localStorage.removeItem(LAST_ORPHAN_SWEEP_KEY);
      localStorage.setItem(FORMER_SWEEP_KEY, FORMER_SWEEP_HELD);
    }
    return () => {
      if (previous !== null && previous !== FORMER_SWEEP_HELD) {
        localStorage.setItem(FORMER_SWEEP_KEY, previous);
      } else releaseFormerSweep();
    };
  } catch (cause) {
    throw new Error(
      'Some photos could not be moved, and this browser has no room to protect them. ' +
        'Free some space for this site, and then reload.',
      { cause },
    );
  }
}

/** Let the old build sweep again, unless the value is its own. */
function releaseFormerSweep(): void {
  try {
    if (localStorage.getItem(FORMER_SWEEP_KEY) === FORMER_SWEEP_HELD) {
      localStorage.removeItem(FORMER_SWEEP_KEY);
    }
  } catch {
    // Site data is blocked, so it was never held back.
  }
}

/**
 * Give every photo back to the former build. Call this when the database stays with it, whichever start
 * moved the photos: without a database here, each photo here belongs to the one that is still there.
 */
export async function returnLegacyImages(): Promise<void> {
  recordFormerPhotos('all');
  // Its own database names them all again. A start that was cut off can have left this.
  releaseFormerSweep();
  try {
    await moveImages(IMAGES_DIRECTORY, LEGACY_IMAGES_DIRECTORY);
    await removeEmptyDirectory(IMAGES_DIRECTORY);
  } catch (error) {
    console.warn('[itemgubbins] could not give the photos back to the former build', error);
  }
}

interface MoveOptions {
  /** Which photos to move, asked only when there are any files. Every one when this is absent. */
  readonly names?: () => Promise<ReadonlySet<string>>;
  /** Copy them, and leave the originals. */
  readonly keepOriginals?: boolean;
}

/** Remove a directory of photos, unless there is something in it. */
async function removeEmptyDirectory(name: string): Promise<void> {
  try {
    // Not recursive, so the browser refuses when it is not empty.
    await (await navigator.storage.getDirectory()).removeEntry(name);
  } catch {
    // It has photos, or it is not there. An empty one does no harm.
  }
}

/**
 * Move photos from one directory to another, and return the names of those that did not move. The empty
 * directory stays. On a full device it could not be made again, and the photos could then not go back.
 */
async function moveImages(
  from: string,
  to: string,
  { names: wanted, keepOriginals = false }: MoveOptions = {},
): Promise<ReadonlySet<string>> {
  const root = await navigator.storage.getDirectory();
  let source: FileSystemDirectoryHandle;
  try {
    source = await root.getDirectoryHandle(from);
  } catch (error) {
    if (isNotFound(error)) return new Set();
    throw error;
  }

  // Listed first, because moving a file changes the directory that is being listed.
  const files: string[] = [];
  // Async-iterable in every browser that has OPFS, but not yet in lib.dom.
  const entries = (source as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
  for await (const [name, handle] of entries) if (handle.kind === 'file') files.push(name);
  const included = files.length > 0 ? await wanted?.() : undefined;
  const names = included ? files.filter((name) => included.has(name)) : files;

  const notMoved = new Set<string>();
  if (names.length > 0) {
    const target = await root.getDirectoryHandle(to, { create: true });
    for (const name of names) {
      // One photo that fails must not stop the others.
      try {
        await moveImage(source, target, name, keepOriginals);
      } catch (error) {
        console.warn(`[itemgubbins] could not move the photo ${name}`, error);
        notMoved.add(name);
      }
    }
  }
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
  keepOriginal: boolean,
): Promise<void> {
  const present = await (await findFile(target, name))?.getFile();
  if (present && present.size > 0) {
    if (!keepOriginal) await removeFile(source, name);
    return;
  }
  const transfer = keepOriginal ? copyFile : moveFile;
  await transfer({ directory: source, name }, { directory: target, name });
}
