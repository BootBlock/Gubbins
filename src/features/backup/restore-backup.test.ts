/**
 * Restoring is not all-or-nothing past the database commit (issue #639).
 *
 * Every restore writes the data first and re-hydrates the full-resolution images afterwards. A
 * failure in that second step used to unwind the whole call, so the user was told "the restore
 * failed" over a device whose old data was already gone and whose new data was already there —
 * and in the exact-copy path the worker had been disposed with no reload scheduled, leaving the
 * app unable to answer a query. These assert the other shape: the images are counted, the
 * restore is reported as the partial success it is, and the caller still reloads or refreshes.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SyncSnapshot } from '@/features/sync/snapshot';
import type { ParsedBackup } from './backup-format';

const writeImageFiles = vi.hoisted(() => vi.fn());
const overwriteDatabaseFile = vi.hoisted(() => vi.fn(async () => ({ unfinished: false })));
const restoreSnapshot = vi.hoisted(() => vi.fn());
const applySettings = vi.hoisted(() => vi.fn(() => 0));
const transaction = vi.hoisted(() => vi.fn());

const acknowledgeDbLoss = vi.hoisted(() => vi.fn());
vi.mock('@/db/db-presence', () => ({ acknowledgeDbLoss }));
vi.mock('@/features/images/opfs-images', () => ({ writeImageFiles }));
vi.mock('@/db/client', () => ({ getDatabaseDriver: () => ({ transaction }) }));
vi.mock('@/features/sync/snapshot', () => ({
  restoreSnapshot,
  buildSchemaDictionary: vi.fn(async () => ({})),
  buildCloneStatements: vi.fn(() => []),
  withCaptureDisabled: (statements: unknown) => statements,
  withRecomputeDeferred: (statements: unknown) => statements,
  withDeferredForeignKeys: (statements: unknown) => statements,
  SYNC_TABLES: [],
}));
vi.mock('@/db/repositories', () => ({
  ITEM_HISTORY_TABLE: 'item_history',
  STOCK_DELTAS_TABLE: 'stock_deltas',
}));
vi.mock('@/app/error/safe-mode-actions', () => ({ overwriteDatabaseFile }));
vi.mock('./backup-settings', () => ({ applySettings }));
const holdStoredSettings = vi.hoisted(() => vi.fn());
vi.mock('@/lib/persist', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/persist')>()),
  holdStoredSettings,
}));

const { consumeRestoreNotice, rememberRestoreNotice, restoreBackup } = await import('./restore-backup');
const { useSessionStore } = await import('@/state/stores/useSessionStore');
const { ADMIN_USER_ID } = await import('@/db/repositories/constants');
const { UNRESTRICTED_AUTHORITY } = await import('@/features/users/permissions');

/** Bytes that begin with the SQLite 3 magic header — enough for the paths exercised here. */
const SQLITE_BYTES = new TextEncoder().encode('SQLite format 3\0payload');

/** A parsed backup carrying `images` full-resolution files, optionally with an exact copy. */
function parsedBackup(images: number, sqlite: Uint8Array | null = null): ParsedBackup {
  return {
    manifest: null,
    manifestUnreadable: false,
    snapshot: { tables: { items: [{ id: 'item-a' }, { id: 'item-b' }] } } as unknown as SyncSnapshot,
    sqlite,
    images: Array.from({ length: images }, (_, i) => ({
      name: `image-${i}.webp`,
      bytes: new Uint8Array([i]),
    })),
    settings: null,
  };
}

/** What {@link writeImageFiles} reports when `missed` files would not write. */
function imageReport(missed: number) {
  return {
    failed: Array.from({ length: missed }, (_, i) => `image-${i}.webp`),
    failure: missed > 0 ? new Error('QuotaExceededError') : undefined,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  applySettings.mockReturnValue(0);
  writeImageFiles.mockResolvedValue(imageReport(0));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('restoreBackup — images that will not write (issue #639)', () => {
  it('reports a merge that landed minus some images, rather than throwing', async () => {
    writeImageFiles.mockResolvedValue(imageReport(3));

    const outcome = await restoreBackup(parsedBackup(4), 'merge');

    expect(restoreSnapshot).toHaveBeenCalledOnce(); // the data itself went in
    // It names the photos again, so they need no protection from the sweep.
    expect(acknowledgeDbLoss).toHaveBeenCalled();
    expect(outcome.imagesMissed).toBe(3);
    expect(outcome.images).toBe(4);
    expect(outcome.settingsMissed).toBe(false);
  });

  it('still requires the reload after an exact-copy replace, so the disposed worker comes back', async () => {
    writeImageFiles.mockResolvedValue(imageReport(1));

    const outcome = await restoreBackup(parsedBackup(2, SQLITE_BYTES), 'replace');

    expect(overwriteDatabaseFile).toHaveBeenCalledOnce();
    // The whole hazard in one assertion: the worker is gone, so a caller that treated this as a
    // failure would leave the app with nothing to talk to and no reason to reload.
    expect(outcome.reloadRequired).toBe(true);
    expect(outcome.imagesMissed).toBe(1);
  });

  it('reports the shortfall from a wipe-and-clone replace too, without a reload', async () => {
    writeImageFiles.mockResolvedValue(imageReport(2));

    const outcome = await restoreBackup(parsedBackup(2), 'replace');

    expect(transaction).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({ reloadRequired: false, imagesMissed: 2 });
  });

  it('says nothing about images when they all land', async () => {
    writeImageFiles.mockResolvedValue(imageReport(0));

    const outcome = await restoreBackup(parsedBackup(3), 'merge');

    expect(outcome.imagesMissed).toBe(0);
    expect(outcome.message).toBe('Merged in backup — 2 items, 3 images.');
  });

  it('skips the write entirely for a backup that carries no images', async () => {
    const outcome = await restoreBackup(parsedBackup(0), 'merge');

    expect(writeImageFiles).not.toHaveBeenCalled();
    expect(outcome.imagesMissed).toBe(0);
  });
});

describe('restoreBackup — a database that is stored but still has a step to finish (#203)', () => {
  const settings = { 'itemgubbins:layout': '{}' } as unknown as ParsedBackup['settings'];

  it('writes the images and the settings beside it, and reports every part that is missing', async () => {
    overwriteDatabaseFile.mockResolvedValueOnce({ unfinished: true });
    writeImageFiles.mockResolvedValue(imageReport(1));
    applySettings.mockReturnValue(1);

    const outcome = await restoreBackup({ ...parsedBackup(2, SQLITE_BYTES), settings }, 'replace');

    expect(applySettings).toHaveBeenCalledOnce();
    expect(outcome).toMatchObject({
      unfinished: true,
      reloadRequired: true,
      images: 2,
      imagesMissed: 1,
      settingsMissed: false,
    });
  });
});

describe('restoreBackup — the stores that still have the old settings', () => {
  const settings = { 'itemgubbins:layout': '{}' } as unknown as ParsedBackup['settings'];

  it('stops them once the settings are written, and not before', async () => {
    applySettings.mockImplementation(() => {
      expect(holdStoredSettings).not.toHaveBeenCalled();
      return 1;
    });
    await restoreBackup({ ...parsedBackup(0), settings }, 'merge');
    expect(holdStoredSettings).toHaveBeenCalledOnce();
  });

  it('lets them save when the page goes on without a reload', async () => {
    const outcome = await restoreBackup(parsedBackup(0), 'merge');
    expect(outcome.reloadRequired).toBe(false);
    expect(holdStoredSettings).not.toHaveBeenCalled();
  });
});

describe('restoreBackup — settings that the browser refuses to store', () => {
  const settings = { 'itemgubbins:layout': '{}' } as unknown as ParsedBackup['settings'];

  it.each([
    ['merge', null],
    ['replace', null],
    ['replace', SQLITE_BYTES],
  ] as const)('is a %s that landed without its settings, and not a failure', async (mode, sqlite) => {
    applySettings.mockImplementation(() => {
      throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    });

    const outcome = await restoreBackup({ ...parsedBackup(0, sqlite), settings }, mode);

    // Some of the keys can be written before the refusal, and the stores only read them at a start.
    expect(outcome).toMatchObject({ settingsMissed: true, reloadRequired: true, unfinished: false });
    expect(outcome.message).not.toContain('settings');
    expect(holdStoredSettings).toHaveBeenCalledOnce();
  });
});

describe('the post-reload notice', () => {
  beforeEach(() => {
    sessionStorage.clear();
  });

  it('carries its tone across the reload, so a partial success is not said in the success voice', () => {
    rememberRestoreNotice({ message: 'Replaced from backup — 2 items.', tone: 'warning' });

    expect(consumeRestoreNotice()).toEqual({
      message: 'Replaced from backup — 2 items.',
      tone: 'warning',
    });
  });

  it('is one-shot — a second read after the same restore finds nothing', () => {
    rememberRestoreNotice({ message: 'Merged in backup — 2 items.', tone: 'info' });

    expect(consumeRestoreNotice()).not.toBeNull();
    expect(consumeRestoreNotice()).toBeNull();
  });

  it('discards a stored value it cannot read, rather than showing it every mount', () => {
    sessionStorage.setItem('itemgubbins:backup-restored', 'not json');

    expect(consumeRestoreNotice()).toBeNull();
    expect(sessionStorage.getItem('itemgubbins:backup-restored')).toBeNull();
  });
});

describe('restoreBackup is inside the permission boundary (issue #519)', () => {
  afterEach(() => {
    useSessionStore.getState().setResolved(UNRESTRICTED_AUTHORITY, ADMIN_USER_ID);
  });

  it('refuses a session without `backup:write`, before a single row is written', async () => {
    // A Viewer: reads everything, holds no backup key at all.
    useSessionStore.getState().setResolved({ mode: 'granted', grants: new Set(['items:read']) }, 'user-1');

    await expect(restoreBackup(parsedBackup(1), 'merge')).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    // The upsert that would have re-created every record the backup carries never ran.
    expect(restoreSnapshot).not.toHaveBeenCalled();
    expect(overwriteDatabaseFile).not.toHaveBeenCalled();
    expect(applySettings).not.toHaveBeenCalled();
  });

  it('allows a role that holds `backup:write`', async () => {
    useSessionStore.getState().setResolved({ mode: 'granted', grants: new Set(['backup:write']) }, 'user-1');

    await expect(restoreBackup(parsedBackup(0), 'merge')).resolves.toMatchObject({
      imagesMissed: 0,
    });
    expect(restoreSnapshot).toHaveBeenCalledOnce();
  });
});
