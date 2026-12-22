import { Fragment, useId, useRef, useState } from 'react';
import {
  Banner,
  Button,
  Checkbox,
  Input,
  LiveRegion,
  Modal,
  Radio,
  Surface,
  useDialogIsBusy,
  useReportDialogBusy,
} from '@/components/foundry';
import {
  DatabaseIcon,
  DownloadIcon,
  HistoryIcon,
  ImageIcon,
  PackageIcon,
  RestoreIcon,
  SettingsIcon,
  UploadIcon,
} from '@/components/icons';
import { plural } from '@/lib/plural';
import { useFormatters } from '@/lib/useFormatters';
import { getItemRepository } from '@/db/repositories';
import { estimateStorage } from '@/features/storage/storage-api';
import { useConfirmSaved } from '@/components/useConfirmSaved';
import { prepareSave } from '@/lib/save-file';
import { useT } from '@/features/i18n';
import { RestoredReload } from '@/app/error/RestoredReload';
import { describeMissedParts, isPartial, type RestoreShortfall } from '@/app/error/restore-shortfall';
import { can } from '@/features/users/permissions';
import { useSessionStore } from '@/state/stores/useSessionStore';
import { BACKUP_FILE_KIND, backupFilename, createBackup, type BackupResult } from './build-backup';
import {
  readBackup,
  rememberRestoreNotice,
  restoreBackup,
  type RestoreMode,
  type RestoreNotice,
} from './restore-backup';
import { DEFAULT_BACKUP_SELECTION, type BackupSelection, type ParsedBackup } from './backup-format';
import {
  DEFAULT_SETTINGS_GROUPS,
  SETTINGS_GROUP_IDS,
  allSettingsGroups,
  settingsGroupsPresent,
  type SettingsGroupSelection,
} from './settings-groups';
import { SettingsGroupPicker } from './SettingsGroupPicker';
import { useErrorMessage } from '@/features/errors';
import {
  REPLACE_CONFIRM_WORD,
  assessQuota,
  assessRestoreImpact,
  estimateBackupBytes,
  isReplaceConfirmed,
} from './restore-safety';

type Tab = 'create' | 'restore';

/** The boolean flags of a {@link BackupSelection} — i.e. everything the toggle rows can drive. */
type BackupToggleKey = {
  [K in keyof BackupSelection]: BackupSelection[K] extends boolean ? K : never;
}[keyof BackupSelection];

/** The toggle rows in the Create tab — each maps to a {@link BackupSelection} flag. */
const TOGGLES: {
  key: BackupToggleKey;
  label: string;
  hint: string;
  icon: typeof DatabaseIcon;
}[] = [
  {
    key: 'images',
    label: 'Full-resolution images',
    hint: 'The original image files. The biggest part of a backup — turn off for a small, fast backup.',
    icon: ImageIcon,
  },
  {
    key: 'history',
    label: 'Activity history & audit log',
    hint: 'Every per-item event and gauge change. Can be large for long-lived inventories.',
    icon: HistoryIcon,
  },
  {
    key: 'removedItems',
    label: 'Removed (decommissioned) items',
    hint: 'Include soft-deleted items, not just active ones.',
    icon: PackageIcon,
  },
  {
    key: 'settings',
    label: 'App settings & preferences',
    hint: 'Theme, units, dashboard layout and saved searches. Your bridge token is never included.',
    icon: SettingsIcon,
  },
  {
    key: 'rawSqlite',
    label: 'Exact database copy (.sqlite)',
    hint: 'A byte-for-byte database file for guaranteed recovery. Always complete — the filters above shape only the portable copy.',
    icon: DatabaseIcon,
  },
];

/**
 * The Backup & Restore dialog (spec §2 versioned backup, §2.7 full archive, §3).
 *
 * Create: choose what to include and download a single `.zip` (a portable, version-guarded
 * data snapshot + an exact `.sqlite` copy + full-resolution images + settings). Restore: pick
 * a backup, preview its contents, and merge it into the current data or replace everything.
 */
export function BackupDialog({
  open,
  onClose,
  onRestored,
}: {
  open: boolean;
  onClose: () => void;
  /** Called after a reload-free restore (merge / clone) so the host can refresh in place. */
  onRestored?: (notice: RestoreNotice) => void;
}) {
  return (
    <Modal
      open={open}
      onClose={onClose}
      title="Backup & restore"
      description="Save everything to a file, or restore from one."
    >
      <BackupTabs onClose={onClose} onRestored={onRestored} />
    </Modal>
  );
}

/**
 * The dialog's body, a component of its own so it can read the frame's in-flight answer
 * ({@link useDialogIsBusy}) — which is published by the {@link Modal} above it, and so is not in
 * scope for the component that renders that Modal.
 */
function BackupTabs({
  onClose,
  onRestored,
}: {
  onClose: () => void;
  onRestored?: (notice: RestoreNotice) => void;
}) {
  // Issue #519: `createBackup` and `restoreBackup` now refuse a session that lacks the key, so a
  // tab the role cannot use would only be a panel that throws on its own action button.
  const t = useT();
  const authority = useSessionStore((state) => state.authority);
  const mayCreate = can(authority, 'backup:read');
  const mayRestore = can(authority, 'backup:write');

  const [tab, setTab] = useState<Tab>(() => (mayCreate ? 'create' : 'restore'));
  // Issue #429: the initialiser above runs once, but the authority can narrow while the dialog is
  // open — a role change from another device lands on a sync, and this screen re-resolves it. A
  // `tab` left pointing at a half that is no longer rendered would show an empty dialog, so the
  // rendered tab falls back to whichever half the role still holds.
  const activeTab: Tab =
    (tab === 'create' && !mayCreate) || (tab === 'restore' && !mayRestore)
      ? mayCreate
        ? 'create'
        : 'restore'
      : tab;
  // Switching tab unmounts the panel behind it, so while a backup or a restore is running the
  // rail is a third way to lose the outcome — exactly what closing the dialog would do. It is
  // held with the same answer the frame gives Escape, the backdrop and the ✕ (issue #654).
  const busy = useDialogIsBusy();

  // A replaced database that only a reload can finish. The dialog then offers nothing else and cannot be
  // closed: the stores hold the old settings, and the next change to one would save them over the restored
  // ones. It is held here and not in the panel, which goes if the role narrows.
  const [unfinished, setUnfinished] = useState<RestoreShortfall | null>(null);
  useReportDialogBusy(unfinished !== null);
  if (unfinished) return <RestoredReload shortfall={unfinished} />;

  return (
    <div className="space-y-4">
      <div
        role="tablist"
        aria-label="Backup or restore"
        className="flex gap-1 rounded-lg bg-secondary/40 p-1"
      >
        {mayCreate ? (
          <TabButton active={activeTab === 'create'} onClick={() => setTab('create')} disabled={busy}>
            <DownloadIcon /> Create backup
          </TabButton>
        ) : null}
        {mayRestore ? (
          <TabButton active={activeTab === 'restore'} onClick={() => setTab('restore')} disabled={busy}>
            <UploadIcon /> Restore
          </TabButton>
        ) : null}
      </div>

      {activeTab === 'create' && mayCreate ? <CreatePanel /> : null}
      {activeTab === 'restore' && mayRestore ? (
        <RestorePanel
          onClose={onClose}
          onRestored={onRestored}
          onUnfinished={setUnfinished}
          mayReplace={mayCreate}
        />
      ) : null}
      {!mayCreate && !mayRestore ? (
        <p className="text-sm text-muted-foreground">{t('backup.denied.noAccess')}</p>
      ) : null}
    </div>
  );
}

function TabButton({
  active,
  onClick,
  disabled,
  children,
}: {
  active: boolean;
  onClick: () => void;
  disabled?: boolean;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      // `aria-disabled`, not the native attribute — the pattern the Foundry Menu already uses for
      // a held row. A tab belongs to a composite widget, and `disabled` would take it out of the
      // dialog's Tab cycle altogether (`focus-trap.ts` skips `[disabled]`), so the rail would
      // disappear from the keyboard instead of saying why it is unavailable.
      aria-disabled={disabled || undefined}
      onClick={() => {
        if (disabled) return;
        onClick();
      }}
      className={`flex flex-1 items-center justify-center gap-2 rounded-md px-3 py-1.5 text-sm font-medium transition-colors aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:size-4 ${
        active ? 'bg-card text-foreground shadow-sm' : 'text-muted-foreground hover:text-foreground'
      }`}
    >
      {children}
    </button>
  );
}

// --- Create -------------------------------------------------------------------------

function CreatePanel() {
  const fmt = useFormatters();
  const [selection, setSelection] = useState<BackupSelection>(DEFAULT_BACKUP_SELECTION);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<BackupResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const describeError = useErrorMessage();

  // Building the archive is long and cannot be called off part-way, and the summary below is the
  // only place the filename and size are ever shown. Hold the dialog until it lands (issue #654).
  useReportDialogBusy(busy);

  const toggle = (key: BackupToggleKey) => setSelection((prev) => ({ ...prev, [key]: !prev[key] }));

  const run = async () => {
    // Issue #429: the render gate above unmounts this panel for a role without `backup:read`, but
    // the authority can narrow between the render that offered the button and the click that
    // reaches here (a role change arrives on a sync). Re-read it at the moment of the action so an
    // export can never be driven by a control that outlived its gate. `createBackup` refuses the
    // same session anyway (issue #519) — this is the courtesy that stops the refusal being a throw.
    if (!can(useSessionStore.getState().authority, 'backup:read')) return;
    setBusy(true);
    setError(null);
    setResult(null);
    try {
      setResult(await createBackup(selection));
    } catch (err) {
      setError(describeError(err, 'The backup could not be created.'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Your inventory and all records are <strong>always included</strong> as a portable, restorable data
        file. Choose what else to add:
      </p>

      <fieldset className="space-y-1">
        <legend className="sr-only">Backup contents</legend>
        {TOGGLES.map(({ key, label, hint, icon: Icon }) => (
          <Fragment key={key}>
            <label className="flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 hover:bg-secondary/40 [&_svg]:size-5">
              <Checkbox
                checked={selection[key]}
                onChange={() => toggle(key)}
                className="mt-0.5"
                data-testid={`backup-toggle-${key}`}
              />
              <Icon className="mt-0.5 text-muted-foreground" />
              <span className="flex-1">
                <span className="block text-sm font-medium">{label}</span>
                <span className="block text-xs text-muted-foreground">{hint}</span>
              </span>
            </label>
            {/* The settings toggle opens into a per-group picker (issue #175): the user decides
                which parts of their settings travel, rather than all-or-nothing. */}
            {key === 'settings' && selection.settings ? (
              <div className="ml-7">
                <SettingsGroupPicker
                  ids={SETTINGS_GROUP_IDS}
                  value={selection.settingGroups}
                  onChange={(settingGroups) => setSelection((prev) => ({ ...prev, settingGroups }))}
                  titleKey="backup.settings.chooseTitle"
                  hintKey="backup.settings.chooseHint"
                  emptyKey="backup.settings.none"
                  testIdPrefix="backup-setting-group"
                />
              </div>
            ) : null}
          </Fragment>
        ))}
      </fieldset>

      {result ? (
        <Surface className="space-y-1 p-3 text-sm">
          <p className="font-medium text-foreground">Backup downloaded</p>
          <p className="text-muted-foreground">
            {result.filename} · {fmt.bytes(result.size)} · {result.manifest.counts.items} items
            {result.manifest.counts.images > 0 ? `, ${result.manifest.counts.images} images` : ''}
          </p>
        </Surface>
      ) : null}
      {error ? <p className="text-sm text-destructive">{error}</p> : null}

      {/* Always-mounted polite region: "Preparing…" and the success summary are
          in-place state changes that a screen reader would otherwise miss (WCAG 4.1.3).
          A separate assertive region handles error outcomes. */}
      <LiveRegion visuallyHidden data-testid="create-backup-live-region">
        {busy ? (
          <p>Preparing backup…</p>
        ) : result ? (
          <p>
            Backup downloaded: {result.filename}, {fmt.bytes(result.size)}, {result.manifest.counts.items}{' '}
            items.
          </p>
        ) : null}
      </LiveRegion>
      <LiveRegion urgency="assertive" visuallyHidden data-testid="create-backup-error-live-region">
        {error ? <p>{error}</p> : null}
      </LiveRegion>

      <div className="flex justify-end">
        <Button onClick={() => void run()} disabled={busy} data-testid="create-backup">
          <DownloadIcon />
          {busy ? 'Preparing…' : 'Create backup'}
        </Button>
      </div>
    </div>
  );
}

// --- Restore ------------------------------------------------------------------------

function RestorePanel({
  onClose,
  onRestored,
  onUnfinished,
  mayReplace,
}: {
  onClose: () => void;
  onRestored?: (notice: RestoreNotice) => void;
  /** Called after a restore that is stored, but that only a reload can finish. */
  onUnfinished: (shortfall: RestoreShortfall) => void;
  /**
   * Whether Replace may be offered (issue #519). A Replace secures a restore point first, and
   * that restore point is a full export of the current database — so it needs `backup:read` on
   * top of the `backup:write` that opened this tab. Offering it without one would walk the user
   * through a save dialog and only then refuse, which is worse than not offering it.
   */
  readonly mayReplace: boolean;
}) {
  const t = useT();
  const fmt = useFormatters();
  const fileRef = useRef<HTMLInputElement>(null);
  const modeName = useId();
  const [file, setFile] = useState<File | null>(null);
  const [parsed, setParsed] = useState<ParsedBackup | null>(null);
  const [mode, setMode] = useState<RestoreMode>('merge');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const describeError = useErrorMessage();
  // The Replace restore point's fallback proof-of-save, where the browser cannot give one (#502).
  const { confirmSaved, confirmSavedDialog } = useConfirmSaved();
  // Live context for the Replace guards: how many items exist now, and the storage head-room.
  const [currentItems, setCurrentItems] = useState<number | null>(null);
  const [storage, setStorage] = useState<{ usage: number; quota: number; supported: boolean } | null>(null);
  const [replaceText, setReplaceText] = useState('');
  // Which of the settings groups the chosen backup carries should land on this device (#175).
  // Defaults match the create tab's, so the device-specific group is opt-in at *both* ends: a
  // backup that happens to carry a bridge address never re-points a different device by default.
  const [settingGroups, setSettingGroups] = useState<SettingsGroupSelection>(DEFAULT_SETTINGS_GROUPS);

  // A restore is under way — as opposed to a backup file merely being read, which `busy` also
  // covers. Only the former is worth holding the dialog for: reading a file changes nothing and
  // costs a re-pick to abandon, whereas from here on the current data is being replaced, and a
  // dismissal that unmounted this panel would take the failure path down with it — leaving a
  // restore that threw *after* the database was overwritten with nothing to report it (#654).
  //
  // Its own state rather than anything derived from `confirming`: that flag answers "is the
  // confirmation banner up", which the mode radios clear at will, so a guard resting on it could
  // be switched off from the screen *while the database was being replaced*.
  const [restoring, setRestoring] = useState(false);
  useReportDialogBusy(restoring);

  const resetMode = (next: RestoreMode) => {
    setMode(next);
    setConfirming(false);
    setReplaceText('');
  };

  const onFileChosen = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const chosen = event.target.files?.[0] ?? null;
    event.target.value = '';
    // Issue #429: the file picker is the only way to stage a restore, so it is guarded on the same
    // key as the restore itself. Hiding the panel already takes the input off the page; this stops
    // a pick that was already in the OS dialog when the authority narrowed from staging a backup
    // this session may no longer apply.
    if (!can(useSessionStore.getState().authority, 'backup:write')) return;
    setFile(chosen);
    setParsed(null);
    setConfirming(false);
    setError(null);
    setReplaceText('');
    setCurrentItems(null);
    setStorage(null);
    setSettingGroups(DEFAULT_SETTINGS_GROUPS);
    if (!chosen) return;
    setBusy(true);
    try {
      const result = await readBackup(chosen);
      setParsed(result);
      // Gather the live context the Replace guards need (best-effort; never blocks the preview).
      const [count, estimate] = await Promise.all([
        getItemRepository()
          .count()
          .catch(() => null),
        estimateStorage().catch(() => null),
      ]);
      setCurrentItems(count);
      setStorage(
        estimate ? { usage: estimate.usage, quota: estimate.quota, supported: estimate.supported } : null,
      );
    } catch (err) {
      setError(describeError(err, 'That file could not be read as a backup.'));
    } finally {
      setBusy(false);
    }
  };

  const confirmRestore = async () => {
    if (!parsed) return;
    // Issue #429: the last check before anything is overwritten, against the authority as it stands
    // *now* rather than as it stood when this panel rendered. Replace needs `backup:read` on top,
    // because it exports a restore point first — refusing here leaves the current data untouched,
    // whereas discovering it inside the export would have already walked the user through a save
    // dialog. `restoreBackup` refuses the same session too (issue #519); this keeps it from throwing.
    const authorityNow = useSessionStore.getState().authority;
    if (!can(authorityNow, 'backup:write')) return;
    if (mode === 'replace' && !can(authorityNow, 'backup:read')) return;
    if (mode === 'replace' && !isReplaceConfirmed(replaceText)) return; // type-to-confirm guard
    setBusy(true);
    // Raised for exactly as long as this runs, and lowered in the `finally` below so every way
    // out of it — the abandoned save picker, an unsecured restore point, a throw, the reload —
    // releases the dialog rather than only the paths that remembered to.
    setRestoring(true);
    setError(null);
    try {
      // Safety net: capture the current data as a saved "restore point" *before* a destructive
      // Replace overwrites it, so a wrong restore can be undone. Abort unless the file provably
      // reached the user — never wipe without first securing what's there (issue #502).
      if (mode === 'replace') {
        // Reserved here, inside the click: the picker that can confirm a save needs the user
        // gesture, and building the zip below takes far longer than that gesture survives.
        const saver = await prepareSave(backupFilename('itemgubbins-restore-point'), BACKUP_FILE_KIND);
        if (!saver) {
          // The user closed the save dialog. That is an answer — nothing is restored.
          setBusy(false);
          return;
        }
        try {
          // The restore point is the undo for a destructive Replace, so it captures *every*
          // settings group — including the device-specific one the create tab leaves off by
          // default. A safety net the user never chose the shape of must not have holes in it.
          const point = await createBackup(
            { ...DEFAULT_BACKUP_SELECTION, settingGroups: allSettingsGroups(true) },
            { save: { saver, confirmUnverified: confirmSaved } },
          );
          if (!point.secured) {
            setError(
              'The restore point was not confirmed as saved, so the restore was cancelled and your data is unchanged.',
            );
            setBusy(false);
            return;
          }
        } catch (err) {
          setError(
            `Could not save a safety backup of your current data, so the restore was cancelled. ${describeError(
              err,
              '',
            )}`.trim(),
          );
          setBusy(false);
          return;
        }
      }

      const outcome = await restoreBackup(parsed, mode, settingGroups);
      // A restore that could not write every image or setting still *happened*: the data has committed and
      // the old data is gone, so this is a partial success said in a warning voice — never an
      // error, which would send the user looking for records that are no longer there (#639).
      const notice: RestoreNotice = {
        message: [outcome.message, ...describeMissedParts(t, outcome)].join(' '),
        tone: isPartial(outcome) ? 'warning' : 'info',
      };
      if (outcome.reloadRequired) {
        rememberRestoreNotice(notice); // survives the reload, shown on the Sync screen
        if (outcome.unfinished) onUnfinished(outcome);
        else location.reload();
        return;
      }
      onRestored?.(notice);
      onClose();
    } catch (err) {
      setError(describeError(err, 'The restore failed.'));
      setBusy(false);
      setConfirming(false);
    } finally {
      setRestoring(false);
    }
  };

  /** Then a merge keeps the newest version of a record: see `restoreBackup`. */
  const isLeftover = parsed?.manifest?.origin === 'leftover';
  const backupItems = parsed?.snapshot.tables.items?.length ?? 0;
  const impact = parsed && currentItems !== null ? assessRestoreImpact(currentItems, backupItems) : null;
  const quota =
    parsed && storage
      ? assessQuota(estimateBackupBytes(parsed), storage.usage, storage.quota, storage.supported)
      : null;
  const replaceArmed = isReplaceConfirmed(replaceText);
  const presentSettingGroups = parsed?.settings ? settingsGroupsPresent(parsed.settings) : [];

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Restore from an itemGubbins backup (<code className="rounded bg-secondary/60 px-1">.zip</code>).
      </p>

      <input
        ref={fileRef}
        type="file"
        accept=".zip,application/zip"
        className="hidden"
        data-testid="restore-backup-input"
        onChange={(e) => void onFileChosen(e)}
      />
      <Button variant="outline" onClick={() => fileRef.current?.click()} disabled={busy}>
        <UploadIcon />
        Choose backup file…
      </Button>

      {file && !parsed && !error && busy ? (
        <p className="text-sm text-muted-foreground">Reading {file.name}…</p>
      ) : null}

      {parsed ? (
        <>
          <Surface className="space-y-2 p-3 text-sm">
            <p className="font-medium text-foreground">{file?.name}</p>
            <p className="text-muted-foreground">
              {parsed.manifest
                ? `Created ${new Date(parsed.manifest.createdAt).toLocaleString()} · itemGubbins ${parsed.manifest.appVersion}`
                : 'Backup (data only).'}
            </p>
            <div className="flex flex-wrap gap-1.5">
              <Badge>{parsed.snapshot.tables.items?.length ?? 0} items</Badge>
              {parsed.images.length > 0 ? <Badge>{parsed.images.length} images</Badge> : null}
              {parsed.sqlite ? <Badge>exact .sqlite</Badge> : null}
              {parsed.settings ? <Badge>settings</Badge> : null}
            </div>
          </Surface>

          <fieldset className="space-y-2">
            <legend className="text-xs font-medium uppercase tracking-wide text-muted-foreground">
              How to apply
            </legend>
            {/* Held while anything is running, like every other control here. Changing the mode
                calls `resetMode`, which takes the confirmation banner back down — harmless when
                idle, but mid-restore it would swap the running operation's own controls for the
                idle row and its enabled Close. */}
            <ModeOption
              name={modeName}
              value="merge"
              checked={mode === 'merge'}
              onChange={() => resetMode('merge')}
              label={t('backup.merge.label')}
              hint={t(isLeftover ? 'backup.merge.hintLeftover' : 'backup.merge.hint')}
              disabled={busy}
            />
            {mayReplace ? (
              <ModeOption
                name={modeName}
                value="replace"
                checked={mode === 'replace'}
                onChange={() => resetMode('replace')}
                label="Replace everything"
                hint="Erase current data and restore the backup exactly. We save a restore point first, but it cannot otherwise be undone."
                disabled={busy}
              />
            ) : null}
          </fieldset>

          {/* Only the groups this backup actually carries are offered, so a tick-box can never
              promise to restore something the file doesn't contain (issue #175). */}
          {presentSettingGroups.length > 0 ? (
            <SettingsGroupPicker
              ids={presentSettingGroups}
              value={settingGroups}
              onChange={setSettingGroups}
              titleKey="backup.settings.restoreTitle"
              hintKey="backup.settings.restoreHint"
              emptyKey="backup.settings.noneRestore"
              testIdPrefix="restore-setting-group"
            />
          ) : null}

          {error ? <p className="text-sm text-destructive">{error}</p> : null}

          {confirming ? (
            <Banner tone={mode === 'replace' ? 'danger' : 'warning'}>
              <div className="space-y-3">
                {mode === 'replace' ? (
                  <>
                    <p>
                      This erases all current data on this device and restores the backup exactly, then
                      reloads. <strong>A safety copy of your current data is saved first</strong> so this can
                      be undone, and nothing is erased until that copy is confirmed.
                    </p>
                    {impact ? (
                      <p data-testid="restore-impact">
                        Replacing <strong>{impact.currentItems}</strong> current{' '}
                        {plural(impact.currentItems, 'item')} with <strong>{impact.backupItems}</strong> from
                        the backup.
                      </p>
                    ) : null}
                    {impact?.empty ? (
                      <p className="font-medium text-destructive" data-testid="restore-empty-warning">
                        This backup contains no items — restoring it will erase your inventory.
                      </p>
                    ) : impact?.shrinking ? (
                      <p className="font-medium" data-testid="restore-shrink-warning">
                        The backup has fewer items than you have now — you may lose data.
                      </p>
                    ) : null}
                    {quota && !quota.willFit ? (
                      <p className="font-medium" data-testid="restore-quota-warning">
                        This backup (~{fmt.bytes(quota.incomingBytes)}) may not fit in the storage still
                        available (~{fmt.bytes(quota.availableBytes)}).
                      </p>
                    ) : null}
                    <label className="block space-y-field-gap-compact">
                      <span className="text-xs text-muted-foreground">
                        Type{' '}
                        <code className="rounded bg-secondary/60 px-1 font-mono">{REPLACE_CONFIRM_WORD}</code>{' '}
                        to confirm
                      </span>
                      <Input
                        value={replaceText}
                        onChange={(e) => setReplaceText(e.target.value)}
                        placeholder={REPLACE_CONFIRM_WORD}
                        autoComplete="off"
                        aria-label={`Type ${REPLACE_CONFIRM_WORD} to confirm`}
                        data-testid="replace-confirm-input"
                      />
                    </label>
                  </>
                ) : (
                  <>
                    <p>{t(isLeftover ? 'backup.merge.confirmLeftover' : 'backup.merge.confirm')}</p>
                    {quota && !quota.willFit ? (
                      <p className="font-medium" data-testid="restore-quota-warning">
                        This backup (~{fmt.bytes(quota.incomingBytes)}) may not fit in the storage still
                        available (~{fmt.bytes(quota.availableBytes)}).
                      </p>
                    ) : null}
                  </>
                )}
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant={mode === 'replace' ? 'destructive' : 'primary'}
                    onClick={() => void confirmRestore()}
                    disabled={busy || (mode === 'replace' && !replaceArmed)}
                    data-testid="confirm-restore-backup"
                  >
                    <RestoreIcon />
                    {busy ? 'Restoring…' : mode === 'replace' ? 'Erase & restore' : 'Merge & apply'}
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    onClick={() => {
                      setConfirming(false);
                      setReplaceText('');
                    }}
                    disabled={busy}
                  >
                    Cancel
                  </Button>
                </div>
              </div>
            </Banner>
          ) : (
            <div className="flex justify-end gap-2">
              <Button variant="ghost" onClick={onClose}>
                Close
              </Button>
              <Button
                variant={mode === 'replace' ? 'destructive' : 'primary'}
                onClick={() => setConfirming(true)}
                disabled={busy}
                data-testid="restore-backup"
              >
                <RestoreIcon />
                Restore
              </Button>
            </div>
          )}
        </>
      ) : error ? (
        <p className="text-sm text-destructive">{error}</p>
      ) : null}

      {/* Always-mounted polite region: "Reading {filename}…" and "Restoring…" are
          in-place state changes that a screen reader would otherwise miss (WCAG 4.1.3).
          A separate assertive region handles error outcomes. */}
      <LiveRegion visuallyHidden data-testid="restore-live-region">
        {file && busy && !parsed ? (
          <p>Reading {file.name}…</p>
        ) : file && busy && parsed && confirming ? (
          <p>Restoring…</p>
        ) : null}
      </LiveRegion>
      <LiveRegion urgency="assertive" visuallyHidden data-testid="restore-error-live-region">
        {error ? <p>{error}</p> : null}
      </LiveRegion>
      {/* Opens on top of this dialog only when the restore point's save could not be verified. */}
      {confirmSavedDialog}
    </div>
  );
}

function Badge({ children }: { children: React.ReactNode }) {
  return (
    <span className="rounded-full bg-secondary/70 px-2 py-0.5 text-xs text-muted-foreground">{children}</span>
  );
}

function ModeOption({
  name,
  value,
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  label: string;
  hint: string;
  disabled?: boolean;
}) {
  return (
    // eslint-disable-next-line jsx-a11y/label-has-associated-control -- the nested radio input is correctly associated; the label's text comes from the dynamic {label}/{hint} props, which the linter cannot resolve to a static string.
    <label
      className={`flex cursor-pointer items-start gap-3 rounded-lg border border-border p-3 hover:bg-secondary/40 ${
        disabled ? 'pointer-events-none opacity-50' : ''
      }`}
    >
      <Radio
        name={name}
        value={value}
        checked={checked}
        onChange={onChange}
        disabled={disabled}
        className="mt-0.5"
        data-testid={`restore-mode-${value}`}
      />
      <span className="flex-1">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{hint}</span>
      </span>
    </label>
  );
}
