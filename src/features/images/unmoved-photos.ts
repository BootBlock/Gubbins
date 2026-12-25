/**
 * The photos that could not be moved out of the directory of the former build, while the app is open.
 *
 * An old copy of the app can delete them there, so the move is tried again during the session, and the
 * user is told about them (`UnmovedPhotosBanner.tsx`).
 */
import { create } from 'zustand';
import { forgetFormerPhotos, settleFormerPhotos } from './adopt-legacy-images';
import { isNoPhoto, type FormerPhotos } from './image-directories';

export const useUnmovedPhotosStore = create<{ readonly photos: FormerPhotos }>(() => ({ photos: new Set() }));

/** The wait before the first new attempt. Each later wait is twice as long, up to the last one. */
export const FIRST_RETRY_MS = 30_000;
export const LAST_RETRY_MS = 60 * 60_000;

let timer: ReturnType<typeof setTimeout> | undefined;
let attempt: Promise<void> | null = null;

/** Publish the photos that did not move at the start, and try them again until there are none. */
export function keepMovingPhotos(photos: FormerPhotos, wait = FIRST_RETRY_MS): void {
  clearTimeout(timer);
  useUnmovedPhotosStore.setState({ photos });
  if (isNoPhoto(photos)) return;
  timer = setTimeout(
    () =>
      void movePhotosNow().then(() => {
        keepMovingPhotos(useUnmovedPhotosStore.getState().photos, Math.min(wait * 2, LAST_RETRY_MS));
      }),
    wait,
  );
}

/** Try once more, now. The database must be open. Two attempts never run at the same time. */
export function movePhotosNow(): Promise<void> {
  attempt ??= (async () => {
    useUnmovedPhotosStore.setState({ photos: await settleFormerPhotos() });
  })().finally(() => {
    attempt = null;
  });
  return attempt;
}

/** Take photos that the user deleted out of the ones that are still to be moved. */
export async function forgetDeletedPhotos(names: ReadonlySet<string>): Promise<void> {
  const { photos } = useUnmovedPhotosStore.getState();
  if (photos === 'all' || ![...photos].some((name) => names.has(name))) return;
  useUnmovedPhotosStore.setState({ photos: await forgetFormerPhotos(names) });
}
