/**
 * Recognising names written before the app was renamed from Gubbins to itemGubbins.
 *
 * A backup or archive made by an older build is still a user's own data, and may be the only copy
 * of it. Its manifest kind, its database entry and its settings keys all carry the old name, so
 * the readers translate them through here. Nothing *writes* the old name.
 */

/**
 * `gubbins-backup` → `itemgubbins-backup`, `gubbins:layout` → `itemgubbins:layout`,
 * `database/gubbins.sqlite3` → `database/itemgubbins.sqlite3`. Any other value is returned as it is.
 */
export function fromFormerName(name: string): string {
  return name.replace(/^(database\/)?gubbins(?=[-:.])/i, '$1itemgubbins');
}

/**
 * The same record, with each formerly-named key also present under its current name. The old key
 * stays, because a backup's checksums are recorded against the paths it was written with. A key
 * already present under the current name wins.
 */
export function withCurrentNames<T>(record: Readonly<Record<string, T>>): Record<string, T> {
  const renamed = Object.entries(record).map(([key, value]) => [fromFormerName(key), value] as const);
  return { ...Object.fromEntries(renamed), ...record };
}

/** The `localStorage` prefix the app used before the rename. */
export const FORMER_KEY_PREFIX = 'gubbins:';

/** The IndexedDB store the app used before the rename. It held the chosen sync folder. */
export const FORMER_FS_HANDLE_DB = 'gubbins-fs';

/**
 * Set once the settings saved under the former name are this build's own. Also written out in
 * `public/adopt-gubbins-storage.js`, which cannot import it. `adopt-gubbins-storage.test.ts` runs
 * that script against this constant, and fails if the two differ.
 */
export const STORAGE_ADOPTED_KEY = 'itemgubbins:former-name-adopted';

/** Which databases of the former app the user chose not to be told about: see `features/legacy-data`. */
export const LEFTOVER_DISMISSED_KEY = 'itemgubbins:former-database-dismissed';

/** Which databases of the former app have content, so that no start has to read one again to know. */
export const LEFTOVER_CONTENT_KEY = 'itemgubbins:former-database-content';

/** Photos of the former app that were copied, and that are to be deleted once no database there can name them. */
export const LEFTOVER_PHOTOS_KEY = 'itemgubbins:former-photos-to-delete';

/**
 * Set once the photos are adopted from the directory shared with the build from before the rename: a
 * list of the ones that are still there because they could not be moved. See `image-directories.ts`.
 */
export const FORMER_IMAGES_ADOPTED_KEY = 'itemgubbins:former-images-adopted';

/**
 * What this build writes in place of the time of the former build's last photo sweep, to hold that sweep
 * back: see `holdBackFormerSweep`. It is later than any clock, so the next automatic sweep is never due.
 * `public/adopt-gubbins-storage.js` has it too, and `adopt-gubbins-storage.test.ts` fails if they differ.
 */
export const FORMER_SWEEP_HELD = String(Number.MAX_SAFE_INTEGER);

/** Set once a start has found a database of this build: see {@link hadOwnDatabase}. */
export const OWN_DATABASE_KEY = 'itemgubbins:had-own-database';

/**
 * True when a start on this device has found a database of this build. Then a database under the former name is
 * what an old copy of the app made since, and not the user's data on its way here.
 */
export function hadOwnDatabase(): boolean {
  try {
    return localStorage.getItem(OWN_DATABASE_KEY) !== null;
  } catch {
    return false; // Site data is blocked, so nothing was ever recorded.
  }
}

/**
 * Record that a start **found** a database of this build. The start that made or adopted it must not do this:
 * nothing orders the two on the device. A power cut could then keep the record and undo the new name.
 */
export function recordOwnDatabase(): void {
  try {
    localStorage.setItem(OWN_DATABASE_KEY, '1');
  } catch {
    // Site data is blocked or full. The next start tries again.
  }
}

/**
 * Finish adopting the settings that `public/adopt-gubbins-storage.js` copied: remove the old keys,
 * and record that it is done, so an old copy of the app opened later cannot replace newer settings.
 *
 * Call this only once the database has opened, and while this tab holds the old build's tab lock as
 * well as its own (see `db/tab-lock.ts`). Then no tab of the old build is using these settings, and
 * the user's data is here to go with them. Until then the old keys stay, and each visit copies them
 * again.
 */
export function completeStorageAdoption(storage: Storage = localStorage): void {
  try {
    if (storage.getItem(STORAGE_ADOPTED_KEY) !== null) return;
    const old = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
      (key): key is string => key !== null && key.startsWith(FORMER_KEY_PREFIX),
    );
    // One that was never copied, for want of room, stays: it is the only copy there is.
    for (const key of old) {
      // Not a setting, but the protection of photos that did not move. It goes when they do.
      if (storage.getItem(key) === FORMER_SWEEP_HELD) continue;
      if (storage.getItem(fromFormerName(key)) !== null) storage.removeItem(key);
    }
    storage.setItem(STORAGE_ADOPTED_KEY, '1');
  } catch {
    // Site data is blocked or full. Nothing is lost: the next visit copies and tries again.
  }
}
