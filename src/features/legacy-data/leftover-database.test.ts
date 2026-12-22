import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LeftoverCopy, LeftoverDatabase } from '@/db/rpc/protocol';
import type { BackupSources } from '@/features/backup/backup-format';
import type { FileSaver } from '@/lib/save-file';
import { useSessionStore } from '@/state/stores/useSessionStore';
import {
  deleteLeftover,
  dismissLeftover,
  findLeftoverToReport,
  saveLeftover,
  type SavedLeftover,
} from './leftover-database';

const driver = vi.hoisted(() => ({
  findLeftoverDatabases: vi.fn(),
  copyLeftoverDatabase: vi.fn(),
  deleteLeftoverDatabase: vi.fn(),
}));
vi.mock('@/db/client', () => ({ getDatabaseDriver: () => driver }));

const photos = vi.hoisted(() => ({ readLeftoverPhotos: vi.fn(), deleteLeftoverPhotos: vi.fn() }));
vi.mock('@/features/images/leftover-photos', () => photos);
const locateFormerDatabaseIn = vi.hoisted(() => vi.fn());
vi.mock('@/db/db-storage', async (original) => ({
  ...(await original<typeof import('@/db/db-storage')>()),
  locateFormerDatabaseIn,
}));
const zipInVaultWorker = vi.hoisted(() => vi.fn(async (..._: unknown[]) => new Uint8Array([1])));
vi.mock('@/features/export/zip-in-worker', () => ({ zipInVaultWorker }));

const zipBackup = vi.hoisted(() => vi.fn());
vi.mock('@/features/backup/build-backup', () => ({ zipBackup, UNKNOWN_BASELINE_REVISION: 'unknown' }));

const plain: LeftoverDatabase = { store: 'opfs', fingerprint: 'opfs:1:0:a', hasContent: true };
const pooled: LeftoverDatabase = { store: 'sahpool', fingerprint: 'sahpool:1:0:a', hasContent: true };

const copy: LeftoverCopy = {
  bytes: new Uint8Array([1]),
  journal: null,
  snapshot: {
    tables: {
      items: [{ id: 'i' }],
      roles: [
        { id: 'built-in', is_builtin: 1 },
        { id: 'own', is_builtin: 0 },
      ],
      item_images: [{ id: 'p', full_res_opfs_path: 'images/item.webp' }],
      location_photos: [{ id: 'q', full_res_opfs_path: 'images/place.webp' }],
      settings: [{ id: 's', store_key: 'itemgubbins:layout', field: 'theme' }],
    },
    itemHistory: [{ id: 'h' }],
  } as unknown as LeftoverCopy['snapshot'],
  baselineRevision: 'c0ffee',
  complete: true,
  digest: 'digest',
};
const saver: FileSaver = { filename: 'old.zip', save: vi.fn(async () => 'saved' as const) };
const saved: SavedLeftover = {
  saver,
  outcome: 'saved',
  content: 'complete',
  digest: 'digest',
  photos: ['a.webp'],
  missingPhotos: 0,
};

const { authority } = useSessionStore.getState();

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  driver.copyLeftoverDatabase.mockResolvedValue(copy);
  driver.deleteLeftoverDatabase.mockResolvedValue('deleted');
  photos.readLeftoverPhotos.mockResolvedValue({
    photos: [{ name: 'item.webp', bytes: new Uint8Array([1]) }],
    complete: true,
    missing: 0,
  });
  photos.deleteLeftoverPhotos.mockResolvedValue([]);
  locateFormerDatabaseIn.mockResolvedValue(null);
  driver.findLeftoverDatabases.mockResolvedValue([]);
  zipBackup.mockResolvedValue({ blob: new Blob(['zip']) });
});
afterEach(() => useSessionStore.setState({ authority }));

describe('findLeftoverToReport', () => {
  it('gives the first with content, and remembers the ones without', async () => {
    driver.findLeftoverDatabases.mockResolvedValue([{ ...plain, hasContent: false }, pooled]);
    expect(await findLeftoverToReport()).toEqual(pooled);
    await findLeftoverToReport();
    expect(driver.findLeftoverDatabases).toHaveBeenLastCalledWith({
      ignored: [plain.fingerprint],
      withContent: [pooled.fingerprint],
    });
  });

  it('remembers one dismissal for each store, and only the last', async () => {
    driver.findLeftoverDatabases.mockResolvedValue([]);
    dismissLeftover(plain);
    dismissLeftover(pooled);
    dismissLeftover({ ...plain, fingerprint: 'opfs:2:0:b' });
    expect(await findLeftoverToReport()).toBeNull();
    expect(driver.findLeftoverDatabases).toHaveBeenLastCalledWith({
      ignored: [pooled.fingerprint, 'opfs:2:0:b'],
      withContent: [],
    });
  });
});

describe('saveLeftover', () => {
  it('saves everything but the settings, with what the old database says it was built from', async () => {
    expect(await saveLeftover(plain, saver)).toEqual({ ...saved, photos: ['item.webp'] });
    const [parts] = zipBackup.mock.calls[0] as [BackupSources];
    expect(parts).toMatchObject({ sqlite: copy.bytes, settings: null, baselineRevision: 'c0ffee' });
    expect(parts.origin).toBe('leftover');
    expect(parts.snapshot.tables).toMatchObject({
      items: [{ id: 'i' }],
      settings: [],
      roles: [{ id: 'own' }],
    });
    expect(parts.snapshot.itemHistory).toHaveLength(1);
    expect(photos.readLeftoverPhotos).toHaveBeenCalledWith(new Set(['item.webp', 'place.webp']));
  });

  it('never claims this build’s own baseline for a database that does not say', async () => {
    driver.copyLeftoverDatabase.mockResolvedValue({ ...copy, baselineRevision: null });
    await saveLeftover(plain, saver);
    expect(zipBackup).toHaveBeenCalledWith(expect.objectContaining({ baselineRevision: 'unknown' }));
  });

  it.each([
    ['data', () => driver.copyLeftoverDatabase.mockResolvedValue({ ...copy, complete: false })],
    [
      'a photo',
      () => photos.readLeftoverPhotos.mockResolvedValue({ photos: [], complete: false, missing: 0 }),
    ],
  ])('says that the copy is not complete without %s', async (_, lose) => {
    lose();
    expect(await saveLeftover(plain, saver)).toMatchObject({ content: 'partial' });
  });

  it('saves the stored files of a database that cannot be read, and not as a backup', async () => {
    const journal = new Uint8Array([2]);
    driver.copyLeftoverDatabase.mockResolvedValue({ ...copy, snapshot: null, complete: false, journal });
    expect(await saveLeftover(plain, saver)).toMatchObject({ content: 'stored' });
    expect(zipBackup).not.toHaveBeenCalled();
    expect(zipInVaultWorker).toHaveBeenCalledWith(
      {},
      {
        'gubbins.sqlite3': copy.bytes,
        'gubbins.sqlite3-journal': journal,
        'images/item.webp': new Uint8Array([1]),
      },
    );
  });

  it('needs the permission to make a backup', async () => {
    useSessionStore.setState({ authority: { mode: 'granted', grants: new Set() } });
    await expect(saveLeftover(plain, saver)).rejects.toThrow();
    expect(driver.copyLeftoverDatabase).not.toHaveBeenCalled();
  });
});

describe('deleteLeftover', () => {
  it('deletes what was copied: the database, and then the photos', async () => {
    expect(await deleteLeftover(plain, saved)).toBe('deleted');
    expect(driver.deleteLeftoverDatabase).toHaveBeenCalledWith('opfs', 'digest');
    expect(photos.deleteLeftoverPhotos).toHaveBeenCalledWith(['a.webp']);
  });

  it('keeps the photos when the database changed after the copy', async () => {
    driver.deleteLeftoverDatabase.mockResolvedValue('changed');
    expect(await deleteLeftover(plain, saved)).toBe('changed');
    await findLeftoverToReport();
    expect(photos.deleteLeftoverPhotos).not.toHaveBeenCalled();
  });

  it.each([
    ['has content', [pooled], false],
    ['cannot be read', [], false],
    ['was never used', [{ ...pooled, hasContent: false }], true],
  ])('looks at another old database before it deletes the photos: it %s', async (_, found, isDeleted) => {
    locateFormerDatabaseIn.mockImplementation(async (store: string) => (store === 'sahpool' ? {} : null));
    driver.findLeftoverDatabases.mockResolvedValue(found);
    await deleteLeftover(plain, saved);
    expect(photos.deleteLeftoverPhotos).toHaveBeenCalledTimes(isDeleted ? 1 : 0);
  });

  it('finishes the photos at the next start, when the tab was closed or one could not be deleted', async () => {
    driver.deleteLeftoverDatabase.mockImplementation(async () => {
      // The names are on record before the database goes.
      expect(localStorage.getItem('itemgubbins:former-photos-to-delete')).toBe('["a.webp"]');
      return 'deleted';
    });
    photos.deleteLeftoverPhotos.mockResolvedValueOnce(['a.webp']);
    await deleteLeftover(plain, saved);
    await findLeftoverToReport();
    expect(photos.deleteLeftoverPhotos).toHaveBeenCalledTimes(2);
    await findLeftoverToReport();
    expect(photos.deleteLeftoverPhotos).toHaveBeenCalledTimes(2);
  });

  it('refuses when the copy is not complete', async () => {
    await expect(deleteLeftover(plain, { ...saved, content: 'partial' })).rejects.toThrow(/not complete/);
    expect(driver.deleteLeftoverDatabase).not.toHaveBeenCalled();
  });

  it('needs the permission to change storage', async () => {
    useSessionStore.setState({ authority: { mode: 'granted', grants: new Set(['backup:read']) } });
    await expect(deleteLeftover(plain, saved)).rejects.toThrow();
    expect(driver.deleteLeftoverDatabase).not.toHaveBeenCalled();
  });
});
