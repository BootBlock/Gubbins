/** Where full-resolution photos are kept in OPFS, and the paths that name them in the database. */
import { FORMER_IMAGES_ADOPTED_KEY } from '@/lib/former-name';

/** Where this build keeps them. */
export const IMAGES_DIRECTORY = 'itemgubbins-images';

/** Where the build from before the rename kept them. See `adopt-legacy-images.ts`. */
export const LEGACY_IMAGES_DIRECTORY = 'images';

/**
 * How every stored path begins. It names no directory: the files are in {@link IMAGES_DIRECTORY},
 * and only the last part of a path is used to find one. It stays as it is because the paths are in
 * the user's database, in their backups and on their other devices.
 */
const PATH_PREFIX = 'images';

/** The path that the database stores for a photo file. */
export const imagePathOf = (filename: string): string => `${PATH_PREFIX}/${filename}`;

/** The bare filename in a stored `images/<uuid>.webp` path. */
export function imageFilenameOf(path: string): string | undefined {
  return path.split('/').pop() || undefined;
}

/**
 * Which files in {@link LEGACY_IMAGES_DIRECTORY} are this build's photos: only the ones that could not be
 * moved yet, and in the end none. `'all'` means that this is not known, so none can be ruled out. It is so
 * while the database is still the old build's, and until the database has said which photos it names
 * (see `adopt-legacy-images.ts`).
 *
 * An old copy of the app can be opened after the adoption, and then keeps photos of its own there.
 * Those must not be counted, backed up or deleted as if they belonged to this database.
 */
export type FormerPhotos = 'all' | ReadonlySet<string>;

/** What could not be recorded, so that at least this tab knows. The next one asks the database again. */
let unrecorded: FormerPhotos | null = null;

export function readFormerPhotos(): FormerPhotos {
  if (unrecorded) return unrecorded;
  try {
    const recorded: unknown = JSON.parse(localStorage.getItem(FORMER_IMAGES_ADOPTED_KEY) ?? 'null');
    return Array.isArray(recorded) ? new Set(recorded as string[]) : 'all';
  } catch {
    // Site data is blocked, this is no page, or the record is damaged. Nothing is ruled out.
    return 'all';
  }
}

/**
 * Record which photos are still to be moved. `'all'` needs no room, so an older record that says less can
 * always be withdrawn, even when site data is full.
 */
export function recordFormerPhotos(photos: FormerPhotos): void {
  unrecorded = null;
  try {
    localStorage.removeItem(FORMER_IMAGES_ADOPTED_KEY);
    if (photos !== 'all') localStorage.setItem(FORMER_IMAGES_ADOPTED_KEY, JSON.stringify([...photos]));
  } catch {
    unrecorded = photos;
  }
}

/** True when no photo is left there. */
export const isNoPhoto = (photos: FormerPhotos): boolean => photos !== 'all' && photos.size === 0;

export const isFormerPhoto = (photos: FormerPhotos, name: string): boolean =>
  photos === 'all' || photos.has(name);

let lastPhotoWork: Promise<unknown> = Promise.resolve();

/**
 * Run work that a photo must not change its directory during, or that changes it, one piece at a time. A
 * backup that lists both directories while a photo moves from one to the other can miss it in both.
 */
export function withPhotosInPlace<T>(work: () => Promise<T>): Promise<T> {
  const result = lastPhotoWork.then(work);
  lastPhotoWork = result.catch(() => {});
  return result;
}
