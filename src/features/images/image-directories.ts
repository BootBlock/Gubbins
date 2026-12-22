/** The OPFS directories that hold full-resolution photos. */
import { FORMER_IMAGES_ADOPTED_KEY } from '@/lib/former-name';

/** Where this build keeps them. */
export const IMAGES_DIRECTORY = 'itemgubbins-images';

/** Where the build from before the rename kept them. See `adopt-legacy-images.ts`. */
export const LEGACY_IMAGES_DIRECTORY = 'images';

/**
 * Which files in {@link LEGACY_IMAGES_DIRECTORY} are this build's photos: `'all'` until its photos and
 * database are both adopted, then only the ones that could not be moved yet, and in the end none.
 *
 * An old copy of the app can be opened after the adoption, and then keeps photos of its own there.
 * Those must not be counted, backed up or deleted as if they belonged to this database.
 */
export type FormerPhotos = 'all' | ReadonlySet<string>;

export function readFormerPhotos(storage: () => Storage = () => localStorage): FormerPhotos {
  try {
    const recorded = storage().getItem(FORMER_IMAGES_ADOPTED_KEY);
    return recorded === null ? 'all' : new Set(JSON.parse(recorded) as string[]);
  } catch {
    // Site data is blocked, or this is no page. Nothing was recorded, so nothing is ruled out.
    return 'all';
  }
}

/** Record which photos are still to be moved. Throws when site data is blocked or full. */
export function recordFormerPhotos(names: readonly string[], storage: Storage = localStorage): void {
  storage.setItem(FORMER_IMAGES_ADOPTED_KEY, JSON.stringify(names));
}

export const isFormerPhoto = (photos: FormerPhotos, name: string): boolean =>
  photos === 'all' || photos.has(name);
