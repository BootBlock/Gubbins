/**
 * The single registry of every `itemgubbins:`-namespaced browser-storage key (issue #378).
 *
 * Three consumers need to know which keys exist, and they used to each keep their own list:
 * the Danger Zone's erase catalog (`features/danger-zone/erase-targets.ts`), the backup
 * settings allow-list (`features/backup/backup-settings.ts`), and the Safe-Mode hard reset
 * (`app/error/safe-mode-actions.ts`). The reset is a blanket `itemgubbins:` prefix sweep, so it
 * always caught everything — which is precisely what made the two *curated* lists drifting
 * behind it easy to miss: a new persisted store silently dropped out of erase and backup
 * while nothing appeared broken.
 *
 * So this module is the source of truth. Each entry declares, for one key:
 *
 *  - `storage` — which browser store it lives in. Only `'local'` keys are erasable/backupable;
 *    `'session'` and `'web-lock'` entries are listed so the registry is *complete* (and so the
 *    coverage test can account for them) rather than silently partial.
 *  - `eraseGroup` — the {@link LocalEraseGroupId} whose Danger-Zone target removes it, or
 *    `null` for a key deliberately kept out of the Danger Zone (each `null` carries a `note`
 *    saying why). A `null` is a *decision*; an omission is a bug.
 *  - `backupIncluded` — whether a portable backup file may carry it. Anything device-specific
 *    or secret stays `false`. The user-facing settings *groups* (`features/backup/
 *    settings-groups.ts`, issue #175) remain the authority for what a backup actually carries,
 *    since they also split the preferences blob by field; this flag records the same fact
 *    per key and the guard test asserts the two agree.
 *
 * `storage-keys.test.ts` scans the source tree for `'itemgubbins:…'` literals and fails when one
 * is missing here, so adding a store without registering it breaks the build rather than
 * quietly falling out of both curated lists.
 */

import {
  FORMER_IMAGES_ADOPTED_KEY,
  LEFTOVER_CONTENT_KEY,
  LEFTOVER_DISMISSED_KEY,
  LEFTOVER_PHOTOS_KEY,
  OWN_DATABASE_KEY,
  STORAGE_ADOPTED_KEY,
} from './former-name';

/**
 * The erase targets that own local keys. A subset of `EraseTargetId`: `erase-targets.ts` reads
 * these through a helper whose parameter intersects this union with its own target ids, so a
 * group naming a target that doesn't exist fails to compile there, and a runtime test asserts
 * the matching target really does erase the keys filed under it.
 */
export type LocalEraseGroupId =
  | 'preferences'
  | 'dashboard-layout'
  | 'saved-searches'
  | 'dismissed-alerts'
  | 'cloud-signin'
  | 'sync-links'
  | 'enabled-features'
  | 'local-ui';

/** Where a namespaced key actually lives. */
export type StorageMedium = 'local' | 'session' | 'web-lock';

/** One registered key. */
export interface StorageKeyEntry {
  readonly key: string;
  /** Human-readable owner (the store or module that reads/writes it) — for maintainers. */
  readonly store: string;
  readonly storage: StorageMedium;
  /** The Danger-Zone target that erases it, or `null` when deliberately excluded. */
  readonly eraseGroup: LocalEraseGroupId | null;
  /** Whether a portable backup may carry this key. */
  readonly backupIncluded: boolean;
  /** Required whenever `eraseGroup` is `null` or `storage` isn't `'local'` — explains why. */
  readonly note?: string;
}

/**
 * The emoji picker's remembered panel size. Unlike every other entry this one is not a
 * Zustand `persist` name — `usePersistedSize` reads and writes `localStorage` directly — so
 * the key is defined *here* and imported by the picker, rather than at the call site where
 * no registry could see it.
 */
export const EMOJI_PICKER_SIZE_KEY = 'itemgubbins:emoji-picker-size';

/**
 * The heights of text boxes the user has dragged bigger (issue #615), keyed by the box's
 * `sizeKey`. One key holds every box, for the same reason as the entry above: it is written
 * directly by `foundry/textarea-size.ts` rather than through a Zustand `persist` name, and a
 * key per control would leave the registry unable to name them.
 */
export const TEXTAREA_SIZES_KEY = 'itemgubbins:textarea-sizes';

/**
 * Records the app version that already auto-reloaded this tab to recover from a code chunk the
 * host no longer serves (see `stale-chunk-reload.ts`), so a failed recovery can't loop. Defined
 * here for the same reason as the key above — it is written directly rather than through a
 * Zustand `persist` name.
 */
export const STALE_CHUNK_RELOAD_KEY = 'itemgubbins:stale-chunk-reload';

/**
 * Records that the user chose to open the database in this tab even though the single-tab
 * guard could not arbitrate (see `db/tab-lock.ts`). Defined here for the same reason as the
 * two keys above — it is written directly rather than through a Zustand `persist` name.
 */
export const TAB_LOCK_OVERRIDE_KEY = 'itemgubbins:tab-lock-override';

/**
 * When the automatic orphaned-image sweep last ran (issue #206), so it fires at most once per
 * interval rather than on every launch. Defined here for the same reason as the keys above —
 * `features/maintenance/auto-orphan-sweep.ts` reads and writes it directly, not via a Zustand
 * `persist` name.
 */
export const LAST_ORPHAN_SWEEP_KEY = 'itemgubbins:last-orphan-sweep';

/**
 * The record that this device has held a database before, so a boot that has to create an empty
 * one can tell a browser storage wipe from a first run (issue #505). Defined here for the same
 * reason as the keys above — `db/db-presence.ts` reads and writes it directly, not via a
 * Zustand `persist` name.
 */
export const DB_PRESENCE_KEY = 'itemgubbins:db-presence';

/**
 * Records that the user chose to stop waiting for cross-origin isolation and open the database
 * on the fallback VFS (see `lib/env/isolation-waiver.ts`). Defined here for the same reason as
 * the keys above — it is written directly rather than through a Zustand `persist` name.
 */
export const ISOLATION_WAIVER_KEY = 'itemgubbins:isolation-waiver';

/**
 * Every `itemgubbins:` key, in rough order of how user-visible it is. Keep this list exhaustive:
 * the coverage test compares it against the literals in `src/`.
 *
 * @internal Exported for unit tests only.
 */
export const STORAGE_KEYS = [
  // --- Preferences & layout (the only things a backup carries) ----------------------
  {
    key: 'itemgubbins:preferences',
    store: 'usePreferencesStore',
    storage: 'local',
    eraseGroup: 'preferences',
    backupIncluded: true,
  },
  {
    key: 'itemgubbins:layout',
    store: 'useLayoutStore',
    storage: 'local',
    eraseGroup: 'dashboard-layout',
    backupIncluded: true,
  },
  {
    key: 'itemgubbins:saved-searches',
    store: 'useSavedSearchesStore',
    storage: 'local',
    eraseGroup: 'saved-searches',
    backupIncluded: true,
  },
  {
    key: 'itemgubbins:modules',
    store: 'useModulesStore',
    storage: 'local',
    eraseGroup: 'enabled-features',
    backupIncluded: false,
    note: 'Per-device feature gating — a kiosk and a desktop deliberately differ, so it never travels in a backup.',
  },

  // --- Suppression records (things the user has already been told about) ------------
  {
    key: 'itemgubbins:dismissed-alerts',
    store: 'useDismissedAlertsStore',
    storage: 'local',
    eraseGroup: 'dismissed-alerts',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:notified-reminders',
    store: 'useNotifiedRemindersStore',
    storage: 'local',
    eraseGroup: 'dismissed-alerts',
    backupIncluded: false,
  },

  // --- Sign-in (identity — never backed up) -----------------------------------------
  {
    // Who is signed in on this device (issue #79). Device-local by design: signing in on one
    // device must not sign another in. Holds an id and a display name only — never a role or
    // its grants, which are re-read from the database, so this is not a permissions store.
    key: 'itemgubbins:session',
    store: 'useSessionStore',
    storage: 'local',
    eraseGroup: 'cloud-signin',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:auth',
    store: 'useAuthStore',
    storage: 'local',
    eraseGroup: 'cloud-signin',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:google-drive-token',
    store: 'sync/providers/google-oauth',
    storage: 'local',
    eraseGroup: 'cloud-signin',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:google-oauth-pending',
    store: 'sync/providers/google-oauth',
    // sessionStorage, not localStorage (issue #521): the OAuth `state` nonce is written and read
    // back within one redirect round-trip, so it must die with the tab. It was registered as
    // `local` in error, which made the Danger Zone remove a key that never lived there.
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — the one-shot OAuth `state` nonce, consumed by the redirect that follows it.',
  },
  {
    key: 'itemgubbins:google-oauth-error',
    store: 'sync/providers/google-oauth',
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — a one-shot failure reason handed to the Sync screen after the redirect, then removed.',
  },
  {
    key: 'itemgubbins:sync-conflicts',
    store: 'sync/conflict-store',
    storage: 'local',
    eraseGroup: 'sync-links',
    backupIncluded: false,
  },

  // --- Local odds & ends ------------------------------------------------------------
  {
    key: 'itemgubbins:export',
    store: 'useExportStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:pwa-update-snooze',
    store: 'usePwaUpdateSnoozeStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:location-expansion',
    store: 'useLocationExpansionStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:audit-session',
    store: 'useAuditSessionStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:count-drafts',
    store: 'useCountDraftStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
    // Never backed up: an unfinished count sheet describes what is on *this* device's shelves
    // right now, and is cleared the moment its location is authorised — restoring one onto
    // another machine would offer to resume a walk that machine never started.
  },
  {
    key: 'itemgubbins:milestones',
    store: 'useAchievementsStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
    // The key predates the Achievements screen (issue #412), which grew the store from one
    // milestone boolean into a map of earned achievements. It is deliberately *not* renamed:
    // a new key would read as empty and silently discard what every install had already earned.
  },
  {
    key: EMOJI_PICKER_SIZE_KEY,
    store: 'foundry/emoji-picker (usePersistedSize)',
    storage: 'local',
    eraseGroup: 'local-ui',
    backupIncluded: false,
  },
  {
    key: TEXTAREA_SIZES_KEY,
    store: 'foundry/textarea-size',
    storage: 'local',
    eraseGroup: 'local-ui',
    // Never backed up, for the same reason as the picker's panel size: a height that suits
    // one screen is the wrong height on the next device.
    backupIncluded: false,
  },
  {
    key: 'itemgubbins:clock-skew',
    store: 'useClockSkewStore',
    storage: 'local',
    eraseGroup: 'local-ui',
    // Never backed up: it describes *this* device's clock error, so restoring it onto another
    // machine would apply a correction for a fault that device does not have.
    backupIncluded: false,
  },
  {
    key: LAST_ORPHAN_SWEEP_KEY,
    store: 'features/maintenance/auto-orphan-sweep',
    storage: 'local',
    eraseGroup: 'local-ui',
    // Device-local timing telemetry (when this device last swept its own OPFS): restoring it
    // onto another machine would just delay that device's first sweep, so it never travels.
    backupIncluded: false,
  },

  // --- Deliberately outside the Danger Zone -----------------------------------------
  {
    key: 'itemgubbins:device-id',
    store: 'lib/env/device-id',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: "This device's stable identity. Clearing it would orphan every locally-linked attachment (their stored origin device would stop matching), so it survives every selective erase and only goes in a full reset.",
  },
  {
    key: DB_PRESENCE_KEY,
    store: 'db/db-presence',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Proof that this device has held a database (issue #505). Kept out of every selective erase deliberately: clearing it would make the next genuine storage wipe indistinguishable from a first run, which is the silence this marker exists to break. It is device-specific, so it never travels in a backup, and the Safe-Mode reset clears it before deleting the database it describes.',
  },
  {
    key: STORAGE_ADOPTED_KEY,
    store: 'lib/former-name',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Proof that the settings saved under the former name were adopted. Clearing it on its own would let an old copy of the app replace newer settings, and it says nothing about any other device.',
  },
  {
    key: LEFTOVER_DISMISSED_KEY,
    store: 'features/legacy-data',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Which databases of the former app the user chose not to be told about. It describes files on this device only, and clearing it would only show the notice again.',
  },
  {
    key: LEFTOVER_CONTENT_KEY,
    store: 'features/legacy-data',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Which databases of the former app have content. It describes files on this device only, and clearing it would only have the next start read them again.',
  },
  {
    key: LEFTOVER_PHOTOS_KEY,
    store: 'features/legacy-data',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Photos of the former app that the user chose to delete, and that are still there. Clearing it would leave their files on this device for ever.',
  },
  {
    key: OWN_DATABASE_KEY,
    store: 'lib/former-name',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Proof that this device had a database of this build. Without it, a start that lost that database would take the one of an old copy of the app for it. It says nothing about any other device.',
  },
  {
    key: FORMER_IMAGES_ADOPTED_KEY,
    store: 'features/images/adopt-legacy-images',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Proof that the photos were adopted from the directory shared with the former build, and the names of any that could not be moved yet. It describes files on this device only.',
  },
  {
    key: 'itemgubbins:lab',
    store: 'useLabStore',
    storage: 'local',
    eraseGroup: null,
    backupIncluded: false,
    note: 'Hidden developer overrides. Listing them as an erasable target would advertise a surface that is deliberately undocumented; the full reset still clears them.',
  },
  {
    key: 'itemgubbins:backup-restored',
    store: 'features/backup/restore-backup',
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — a one-shot post-reload notice that dies with the tab.',
  },
  {
    key: 'itemgubbins:stale-chunk-reload',
    store: 'lib/stale-chunk-reload',
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — a one-shot "this tab already reloaded to recover" marker that dies with the tab.',
  },
  {
    key: TAB_LOCK_OVERRIDE_KEY,
    store: 'db/tab-lock',
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — the single-tab guard fails closed, and this records the user overriding it for *this* tab. It must die with the tab, or one override would disarm the guard permanently.',
  },
  {
    key: ISOLATION_WAIVER_KEY,
    store: 'lib/env/isolation-waiver',
    storage: 'session',
    eraseGroup: null,
    backupIncluded: false,
    note: 'sessionStorage, not localStorage — the user telling *this* tab to stop waiting for cross-origin isolation (issue #260). It must die with the tab: the waiver answers one stuck boot, and a permanent one would keep future tabs off the primary VFS long after the worker started behaving.',
  },
  {
    key: 'itemgubbins:db-tab',
    store: 'db/tab-lock',
    storage: 'web-lock',
    eraseGroup: null,
    backupIncluded: false,
    note: 'A Web Locks name, not a stored value — nothing to erase or back up.',
  },
  {
    key: 'itemgubbins:db-restore',
    store: 'db/db-storage',
    storage: 'web-lock',
    eraseGroup: null,
    backupIncluded: false,
    note: 'A Web Locks name, not a stored value. The page and a worker hold it in turn while a restored database is written and put in its place.',
  },
] as const satisfies readonly StorageKeyEntry[];

/**
 * Every registered key, for the coverage test and the hard-reset assertion.
 *
 * @internal Exported for unit tests only.
 */
export const ALL_STORAGE_KEYS: readonly string[] = STORAGE_KEYS.map((entry) => entry.key);

/** The `localStorage` keys a given Danger-Zone target erases, in registry order. */
export function eraseGroupKeys(group: LocalEraseGroupId): readonly string[] {
  return STORAGE_KEYS.filter((entry) => entry.storage === 'local' && entry.eraseGroup === group).map(
    (entry) => entry.key,
  );
}

/**
 * The `localStorage` keys a portable backup may carry, in registry order.
 *
 * @internal Exported for unit tests only.
 */
export function backupIncludedKeys(): readonly string[] {
  return STORAGE_KEYS.filter((entry) => entry.storage === 'local' && entry.backupIncluded).map(
    (entry) => entry.key,
  );
}
