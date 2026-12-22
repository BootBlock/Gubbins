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

/**
 * Set once the settings saved under the former name are safely this build's. Read by
 * `public/adopt-gubbins-storage.js`, which cannot import it; a test pins the two together.
 */
export const STORAGE_ADOPTED_KEY = 'itemgubbins:former-name-adopted';

/**
 * Finish adopting the settings that `public/adopt-gubbins-storage.js` copied: remove the old keys,
 * and record that it is done, so an old copy of the app opened later cannot replace newer settings.
 *
 * Called only once the database has opened, because that proves no tab is still running the old
 * build. Until then the old keys stay, and each visit copies them again.
 */
export function completeStorageAdoption(storage: Storage = localStorage): void {
  try {
    if (storage.getItem(STORAGE_ADOPTED_KEY) !== null) return;
    const old = Array.from({ length: storage.length }, (_, i) => storage.key(i)).filter(
      (key): key is string => key !== null && key.startsWith(FORMER_KEY_PREFIX),
    );
    // One that was never copied, for want of room, stays: it is the only copy there is.
    for (const key of old) {
      if (storage.getItem(fromFormerName(key)) !== null) storage.removeItem(key);
    }
    storage.setItem(STORAGE_ADOPTED_KEY, '1');
  } catch {
    // Site data is blocked or full. Nothing is lost: the next visit copies and tries again.
  }
}
