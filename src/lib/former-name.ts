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
  return name.replace(/^(database\/)?gubbins(?=[-:.])/, '$1itemgubbins');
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
