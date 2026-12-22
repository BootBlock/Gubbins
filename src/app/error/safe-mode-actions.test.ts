/**
 * The destructive raw-`.sqlite` restore (spec §3) and the guards added in issues #198 and #501:
 * prove the incoming database is sound *and* that this build can actually open it, and secure the
 * current one, before anything is overwritten.
 *
 * Also the fallback-VFS half of issue #255: under `opfs-sahpool` the database is *not* a file
 * any directory handle can reach, so every one of these actions has to notice that and go
 * through the worker instead — a rescue that silently wrote beside the real database would be
 * worse than one that refused.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const inspectRestoreCandidate = vi.hoisted(() => vi.fn());
const disposeDatabase = vi.hoisted(() => vi.fn());
const downloadBlob = vi.hoisted(() => vi.fn());
const readDatabaseFile = vi.hoisted(() => vi.fn());
const writeDatabaseFile = vi.hoisted(() => vi.fn());
const wipeDatabaseFiles = vi.hoisted(() => vi.fn());
const exportBinary = vi.hoisted(() => vi.fn());
const query = vi.hoisted(() => vi.fn());
const getRescueDatabaseDriver = vi.hoisted(() =>
  vi.fn(async () => ({ readDatabaseFile, writeDatabaseFile, wipeDatabaseFiles, exportBinary, query })),
);

vi.mock('@/db/restore-candidate', () => ({ inspectRestoreCandidate }));
vi.mock('@/db/client', () => ({ disposeDatabase, getRescueDatabaseDriver }));
vi.mock('@/lib/download', () => ({ downloadBlob, fileTimestamp: () => '20260719-120000' }));
vi.mock('@/features/images/opfs-images', () => ({ removeImagesDirectory: vi.fn() }));
vi.mock('@/lib/app-shell-reset', () => ({ resetAppShell: vi.fn() }));

import {
  DamagedDatabaseError,
  IncompatibleDatabaseError,
  RestorePointError,
  RestorePointNotSavedError,
  captureRestorePoint,
  UnrepairedRestorePointError,
  clearLocalAppState,
  downloadJsonDump,
  downloadRawSqlite,
  hardResetLocalData,
  isSqliteFile,
  overwriteDatabaseFile,
  restoreRawSqlite,
} from './safe-mode-actions';
import { setStorageOutcomeObserver } from '@/features/storage/exhaustion';
import { SAHPOOL_DIRECTORY } from '@/db/db-storage';
import { SimulatedOpfs } from '@/test/simulated-opfs';
import { readDbPresence, writeDbPresence } from '@/db/db-presence';
import { SQLITE_MAGIC } from '@/db/sqlite-header';
import type { SafeSave } from '@/lib/save-file';

const RESTORE_POINT_NAME = 'itemgubbins-restore-point-20260719-120000.sqlite';

/**
 * The restore point's destination (issue #502). Defaults to the browsers that *cannot* report a
 * save — the anchor download, plus the acknowledgement that stands in for one — so these tests
 * keep asserting on `downloadBlob` exactly as they did before the copy had to prove itself.
 */
function anchorSave(confirm: () => Promise<boolean> = async () => true): SafeSave {
  return {
    saver: {
      filename: RESTORE_POINT_NAME,
      save: async (blob: Blob) => {
        downloadBlob(RESTORE_POINT_NAME, blob);
        return 'unverified';
      },
    },
    confirmUnverified: confirm,
  };
}

/** The File System Access route: the write itself reports, so nothing is asked of the user. */
function verifiedSave(onSave: (blob: Blob) => void = () => {}): SafeSave {
  return {
    saver: {
      filename: RESTORE_POINT_NAME,
      save: async (blob: Blob) => {
        onSave(blob);
        return 'saved';
      },
    },
    confirmUnverified: async () => {
      throw new Error('A verified save must never ask the user.');
    },
  };
}

/** A file whose first 16 bytes are the SQLite magic — all the pre-#198 guard ever checked. */
function sqliteBytes(size = 8192): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set(
    Uint8Array.from(SQLITE_MAGIC, (c) => c.charCodeAt(0)),
    0,
  );
  return bytes;
}

function sqliteFile(): File {
  return new File([sqliteBytes()], 'backup.sqlite', { type: 'application/x-sqlite3' });
}

/**
 * Where an overwrite can be made to fail. `write` and `close` are the two halves of the OPFS
 * write — real quota errors usually surface at `close()`, once the staged bytes are committed,
 * so both must be covered. `remove` is a sidecar deletion failing *after* those bytes landed.
 */
type OpfsFailure = 'write' | 'close' | 'remove';

/**
 * Install a fake OPFS root, returning what it saw in order — so a test can assert that the
 * new bytes are written before any sidecar is deleted (#203).
 *
 * `size` is the live database's byte count; `'absent'` is a device with no database yet, and
 * `'unreadable'` is one whose database is there but cannot be read.
 */
function mockOpfs(
  size: number | 'absent' | 'unreadable',
  options: { failAt?: OpfsFailure; sahPool?: boolean; journal?: boolean } = {},
): string[] {
  const events: string[] = [];
  const failWith = (message: string, name: string) => {
    throw new DOMException(message, name);
  };
  const getFileHandle = vi.fn(async (name: string, opts?: { create?: boolean }) => {
    // Only the read path can be missing/unreadable; the overwrite always opens with `create`.
    if (!opts?.create) {
      if (size === 'absent') throw new DOMException('No such file.', 'NotFoundError');
      if (size === 'unreadable') throw new DOMException('Access denied.', 'NoModificationAllowedError');
      if (name.endsWith('-journal') && !options.journal) failWith('No such file.', 'NotFoundError');
    }
    return {
      getFile: async () =>
        new File(
          [typeof size === 'number' && size > 0 ? sqliteBytes(size).slice() : ''],
          'itemgubbins.sqlite3',
        ),
      createWritable: async () => ({
        write: vi.fn(async () => {
          if (options.failAt === 'write') failWith('Quota exceeded.', 'QuotaExceededError');
          events.push('write');
        }),
        close: vi.fn(async () => {
          if (options.failAt === 'close') failWith('Quota exceeded.', 'QuotaExceededError');
          events.push('close');
        }),
        abort: vi.fn(async () => events.push('abort')),
      }),
    };
  });
  const removeEntry = vi.fn(async (name: string) => {
    // A sidecar that isn't there is the normal case after a clean shutdown, not a failure.
    if (options.failAt === 'remove') failWith('Access denied.', 'NoModificationAllowedError');
    if (name.endsWith('-shm')) failWith('No such file.', 'NotFoundError');
    events.push(`remove:${name}`);
  });
  // The fallback VFS's store is a *directory*, and its presence is what tells the main thread
  // the database is somewhere only the worker can reach (issue #255).
  const getDirectoryHandle = vi.fn(async (name: string) => {
    if (!options.sahPool || name !== SAHPOOL_DIRECTORY) {
      failWith('No such directory.', 'NotFoundError');
    }
    // Its slots cannot be read while the worker has them open.
    return { getDirectoryHandle: async () => failWith('In use.', 'NoModificationAllowedError') };
  });
  vi.stubGlobal('navigator', {
    storage: { getDirectory: async () => ({ getFileHandle, getDirectoryHandle, removeEntry }) },
  });
  return events;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  // `location.reload` is the last line of a successful restore. It is stubbed so that no test
  // depends on what the environment makes of a real reload (happy-dom only re-sets the URL).
  vi.stubGlobal('location', { ...window.location, reload: vi.fn() });
  // `clearAllMocks` forgets the *calls* but keeps the implementations, and several tests here
  // install one to record ordering or force a failure — reset the two that would otherwise leak
  // into the next test (the driver mock keeps its own, so it is deliberately not reset).
  downloadBlob.mockReset();
  disposeDatabase.mockReset();
  inspectRestoreCandidate.mockResolvedValue({ status: 'ok', problems: [] });
  writeDatabaseFile.mockResolvedValue({ staleSidecar: null });
  readDatabaseFile.mockResolvedValue(null);
  wipeDatabaseFiles.mockResolvedValue(undefined);
  exportBinary.mockResolvedValue(sqliteBytes());
  query.mockResolvedValue([]);
  // The data-loss marker (issue #505) is real `localStorage`, which these tests both read and
  // write — start each from a device that has recorded nothing.
  localStorage.clear();
  mockOpfs(4096);
});

describe('captureRestorePoint (issue #198)', () => {
  it('saves the current database before it can be overwritten', async () => {
    expect(await captureRestorePoint(anchorSave())).toEqual({ repaired: true });
    expect(downloadBlob).toHaveBeenCalledWith(
      expect.stringContaining('itemgubbins-restore-point-'),
      expect.any(Blob),
    );
  });

  it('reports nothing captured when there is no database yet — which is not a failure', async () => {
    mockOpfs('absent');
    expect(await captureRestorePoint(anchorSave())).toBeNull();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('reports nothing captured for an empty database file', async () => {
    mockOpfs(0);
    expect(await captureRestorePoint(anchorSave())).toBeNull();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('raises a database that is there but unreadable, rather than reporting nothing to save', async () => {
    // The dangerous confusion: treating "I could not read it" as "there was nothing there"
    // would let the restore overwrite real data with no copy behind it.
    mockOpfs('unreadable');
    await expect(captureRestorePoint(anchorSave())).rejects.toThrow(/access denied/i);
  });
});

describe('a database whose last change was interrupted', () => {
  it('has the change rolled back by the worker, because the file alone may be torn', async () => {
    mockOpfs(4096, { journal: true });
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(8192), repaired: true });

    expect(await captureRestorePoint(anchorSave())).toEqual({ repaired: true });
    expect((downloadBlob.mock.calls[0][1] as Blob).size).toBe(8192);
  });

  it.each([
    ['the worker fails', () => readDatabaseFile.mockRejectedValue(new Error('worker is gone'))],
    [
      'the journal cannot be applied',
      () => readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(4096), repaired: false }),
    ],
  ])(
    'is still saved when %s, and nothing is overwritten until the user accepts that copy',
    async (_, fail) => {
      const events = mockOpfs(4096, { journal: true });
      fail();

      await expect(
        restoreRawSqlite(sqliteFile(), { force: true, save: anchorSave() }),
      ).rejects.toBeInstanceOf(UnrepairedRestorePointError);
      expect((downloadBlob.mock.calls[0][1] as Blob).size).toBe(4096);
      expect(events).toEqual([]);

      await restoreRawSqlite(sqliteFile(), { acceptUnrepairedCopy: true, save: anchorSave() });
      expect(events).toContain('close');
    },
  );

  it('is downloaded with word of whether it could be repaired', async () => {
    expect(await downloadRawSqlite()).toEqual({ repaired: true });

    exportBinary.mockRejectedValueOnce(new Error('disk I/O error'));
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(), repaired: false });
    expect(await downloadRawSqlite()).toEqual({ repaired: false });
  });
});

describe('captureRestorePoint — the copy has to prove it landed (issue #502)', () => {
  it('refuses when the user says the file never arrived', async () => {
    // The bug this closes: `<a download>` cannot report, so the old code returned `true`
    // unconditionally and the caller overwrote the database on the strength of it.
    await expect(captureRestorePoint(anchorSave(async () => false))).rejects.toBeInstanceOf(
      RestorePointNotSavedError,
    );
  });

  it('does not ask when the save reported itself', async () => {
    // `verifiedSave` throws if its acknowledgement is reached — a File System Access write that
    // closed cleanly is the answer, and asking again would be noise on every desktop restore.
    const written: Blob[] = [];
    expect(await captureRestorePoint(verifiedSave((blob) => written.push(blob)))).toEqual({ repaired: true });
    expect(written).toHaveLength(1);
    expect(downloadBlob).not.toHaveBeenCalled();
  });
});

describe('restoreRawSqlite (issue #198)', () => {
  it('refuses a damaged database and touches nothing', async () => {
    inspectRestoreCandidate.mockResolvedValue({ status: 'damaged', problems: ['Page 4 is corrupt.'] });

    await expect(restoreRawSqlite(sqliteFile(), { save: anchorSave() })).rejects.toBeInstanceOf(
      DamagedDatabaseError,
    );

    // The live database is still there — and the user was not made to sit through a
    // restore-point download for a file that was never going to be used.
    expect(disposeDatabase).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('carries the specific problems so the user can judge the override', async () => {
    inspectRestoreCandidate.mockResolvedValue({ status: 'damaged', problems: ['Page 4 is corrupt.'] });

    await expect(restoreRawSqlite(sqliteFile(), { save: anchorSave() })).rejects.toMatchObject({
      problems: ['Page 4 is corrupt.'],
    });
  });

  it('proceeds when forced, but still saves a restore point first', async () => {
    inspectRestoreCandidate.mockResolvedValue({ status: 'damaged', problems: ['Page 4 is corrupt.'] });

    await restoreRawSqlite(sqliteFile(), { force: true, save: anchorSave() });

    expect(downloadBlob).toHaveBeenCalledOnce();
    expect(disposeDatabase).toHaveBeenCalledOnce();
  });

  it('does not re-scan the file on a forced retry — the user has already seen the verdict', async () => {
    await restoreRawSqlite(sqliteFile(), { force: true, save: anchorSave() });
    expect(inspectRestoreCandidate).not.toHaveBeenCalled();
  });

  it('proceeds when the deep check could not run — an unverified file is not a blocked one', async () => {
    inspectRestoreCandidate.mockResolvedValue({ status: 'unverified', problems: [] });

    await restoreRawSqlite(sqliteFile(), { save: anchorSave() });

    expect(disposeDatabase).toHaveBeenCalledOnce();
  });

  it('saves the restore point before disposing the worker or overwriting', async () => {
    const order: string[] = [];
    downloadBlob.mockImplementation(() => order.push('restore-point'));
    disposeDatabase.mockImplementation(() => order.push('dispose'));

    await restoreRawSqlite(sqliteFile(), { save: anchorSave() });

    expect(order).toEqual(['restore-point', 'dispose']);
  });

  it('cancels the restore when the current database cannot be saved', async () => {
    downloadBlob.mockImplementation(() => {
      throw new Error('Download blocked.');
    });

    await expect(restoreRawSqlite(sqliteFile(), { save: anchorSave() })).rejects.toBeInstanceOf(
      RestorePointError,
    );
    expect(disposeDatabase).not.toHaveBeenCalled();
  });

  it('cancels the restore when the restore point is not confirmed as saved (issue #502)', async () => {
    // The overwrite is irreversible and this copy is the only undo, so an unconfirmed one is
    // worth exactly as much as a missing one: stop, before anything is written.
    await expect(
      restoreRawSqlite(sqliteFile(), { save: anchorSave(async () => false) }),
    ).rejects.toBeInstanceOf(RestorePointNotSavedError);

    expect(disposeDatabase).not.toHaveBeenCalled();
  });

  it('still rejects a file that is not a SQLite database at all', async () => {
    const json = new File(['{"formatVersion":1}'], 'backup.json');
    await expect(restoreRawSqlite(json, { save: anchorSave() })).rejects.toThrow(/not a SQLite database/);
    expect(inspectRestoreCandidate).not.toHaveBeenCalled();
  });
});

describe('restoreRawSqlite — the reload', () => {
  const reload = vi.fn();
  beforeEach(() => {
    reload.mockClear();
    vi.stubGlobal('location', { reload });
  });

  it('reloads by itself after a clean restore', async () => {
    mockOpfs(4096);
    expect(await restoreRawSqlite(sqliteFile(), { save: anchorSave() })).toMatchObject({ unfinished: false });
    expect(reload).toHaveBeenCalledOnce();
  });

  it('leaves the reload to the user when the last step did not finish', async () => {
    // The user must close the other tabs first, because one of them can have the old file open.
    mockOpfs(4096, { failAt: 'remove' });
    expect(await restoreRawSqlite(sqliteFile(), { save: anchorSave() })).toMatchObject({ unfinished: true });
    expect(reload).not.toHaveBeenCalled();
  });
});

describe('restoreRawSqlite — schema baseline (issue #501)', () => {
  it('refuses an intact database built by another version and touches nothing', async () => {
    // The bug this closes: the file passes every structural check, so the old code overwrote a
    // healthy database with one the next boot would refuse outright.
    inspectRestoreCandidate.mockResolvedValue({ status: 'incompatible', problems: [] });

    await expect(restoreRawSqlite(sqliteFile(), { save: anchorSave() })).rejects.toBeInstanceOf(
      IncompatibleDatabaseError,
    );

    expect(disposeDatabase).not.toHaveBeenCalled();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('proceeds when forced, but still saves a restore point first', async () => {
    // A boot refusal is survivable, so the override stays available — the restore point is what
    // makes it so, and it must still be taken.
    inspectRestoreCandidate.mockResolvedValue({ status: 'incompatible', problems: [] });

    await restoreRawSqlite(sqliteFile(), { force: true, save: anchorSave() });

    expect(downloadBlob).toHaveBeenCalledOnce();
    expect(disposeDatabase).toHaveBeenCalledOnce();
  });
});

describe('overwriteDatabaseFile (issue #203)', () => {
  it('writes and commits the new bytes before it clears the journal sidecars', async () => {
    // A hot rollback journal is the only thing that can repair the current database, so it
    // must outlive every step that could still fail. The `-shm` removal is absent here, which
    // is the ordinary case after a clean shutdown rather than a failure.
    const opfs = new SimulatedOpfs();
    opfs.write('itemgubbins.sqlite3', 'previous');
    opfs.write('itemgubbins.sqlite3-journal', 'log');
    opfs.install();

    await overwriteDatabaseFile(sqliteBytes());

    expect(opfs.log).toEqual([
      'write itemgubbins.sqlite3.restored',
      'remove itemgubbins.sqlite3-journal',
      'remove itemgubbins.sqlite3',
      'move itemgubbins.sqlite3.restored -> itemgubbins.sqlite3',
    ]);
  });

  it.each(['write', 'close'] as const)(
    'leaves the sidecars intact and aborts when the new bytes fail at %s()',
    async (failAt) => {
      // `close()` matters most: OPFS stages the write, so a quota error normally lands there.
      const events = mockOpfs(4096, { failAt });

      await expect(overwriteDatabaseFile(sqliteBytes())).rejects.toThrow(/quota/i);

      // Nothing was deleted: the database is un-updated, not destroyed.
      expect(events.filter((event) => event.startsWith('remove:'))).toEqual([]);
      expect(events).toContain('abort');
    },
  );

  it('reports running out of room to the storage tier (#504)', async () => {
    // This write never reaches the database worker, so nothing else can observe it — and it backs
    // the ordinary backup restore as well as the crash screen. Left unreported, the tier would
    // keep believing the estimate that said there was room for it.
    const onExhausted = vi.fn();
    setStorageOutcomeObserver({ onExhausted, onWriteSucceeded: vi.fn() });
    try {
      mockOpfs(4096, { failAt: 'close' });
      await expect(overwriteDatabaseFile(sqliteBytes())).rejects.toThrow(/quota/i);
      expect(onExhausted).toHaveBeenCalledTimes(1);
    } finally {
      setStorageOutcomeObserver(null);
    }
  });

  it('reports a sidecar removal that fails for a reason other than absence', async () => {
    // The new database is on disk but an old journal survives beside it — replaying that over
    // the fresh file is exactly the corruption the caller must not reload into.
    mockOpfs(4096, { failAt: 'remove' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    expect(await overwriteDatabaseFile(sqliteBytes())).toEqual({ unfinished: true });
    // The user reads only what to do, so the log is where the file and the cause are.
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('itemgubbins.sqlite3-journal'),
      expect.objectContaining({ name: 'NoModificationAllowedError' }),
    );
  });

  it('says that nothing is left to do after a clean write', async () => {
    mockOpfs(4096);
    expect(await overwriteDatabaseFile(sqliteBytes())).toEqual({ unfinished: false });
  });

  /**
   * A restore is the answer to "your data was cleared by the browser" (issue #505), and that
   * notice is re-raised on every boot until it is answered. Leaving it pending would greet the
   * user's reload into their freshly-restored inventory with a screen saying it is gone.
   */
  it('settles a pending data-loss notice once the restored bytes have committed', async () => {
    mockOpfs(4096);
    writeDbPresence({
      version: 1,
      lastSeenAt: 1,
      lastKnownItems: 42,
      unacknowledgedLoss: { detectedAt: 2, lastSeenAt: 1, lastKnownItems: 42 },
    });

    await overwriteDatabaseFile(sqliteBytes());

    expect(readDbPresence()?.unacknowledgedLoss).toBeNull();
  });

  it('settles it even when a stale journal survives — the restore still landed', async () => {
    mockOpfs(4096, { failAt: 'remove' });
    writeDbPresence({
      version: 1,
      lastSeenAt: 1,
      lastKnownItems: 42,
      unacknowledgedLoss: { detectedAt: 2, lastSeenAt: 1, lastKnownItems: 42 },
    });

    expect(await overwriteDatabaseFile(sqliteBytes())).toEqual({ unfinished: true });

    expect(readDbPresence()?.unacknowledgedLoss).toBeNull();
  });

  it('leaves it pending when the write failed — nothing has answered the loss', async () => {
    mockOpfs(4096, { failAt: 'close' });
    const loss = { detectedAt: 2, lastSeenAt: 1, lastKnownItems: 42 };
    writeDbPresence({ version: 1, lastSeenAt: 1, lastKnownItems: 42, unacknowledgedLoss: loss });

    await expect(overwriteDatabaseFile(sqliteBytes())).rejects.toThrow(/quota/i);

    expect(readDbPresence()?.unacknowledgedLoss).toEqual(loss);
  });
});

describe('the opfs-sahpool fallback VFS (issue #255)', () => {
  it('captures the restore point through the worker, since no directory handle can reach it', async () => {
    mockOpfs('absent', { sahPool: true });
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(), repaired: true });

    expect(await captureRestorePoint(anchorSave())).toEqual({ repaired: true });
    expect(downloadBlob).toHaveBeenCalledWith(
      expect.stringContaining('itemgubbins-restore-point-'),
      expect.any(Blob),
    );
  });

  it('captures the pool, not the new database an old copy of the app made beside it', async () => {
    // Keep in the pool a slot that nothing can read, as it is while the worker has it open.
    const opfs = new SimulatedOpfs();
    opfs.write('gubbins.sqlite3', 'typed in the old app');
    opfs.write(`${SAHPOOL_DIRECTORY}/.opaque`, 'unreadable');
    opfs.install();
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(4096), repaired: true });

    expect(await captureRestorePoint(anchorSave())).toEqual({ repaired: true });
    expect((downloadBlob.mock.calls[0][1] as Blob).size).toBe(4096);
  });

  it('reports nothing captured when the pool holds no database', async () => {
    const opfs = new SimulatedOpfs();
    opfs.write(`${SAHPOOL_DIRECTORY}/.opaque/slot`, new Uint8Array(4096));
    opfs.install();

    expect(await captureRestorePoint(anchorSave())).toBeNull();
    expect(downloadBlob).not.toHaveBeenCalled();
  });

  it('writes a restore through the worker, and only then releases it', async () => {
    // The order is the opposite of the plain-OPFS one: dispose first and the pool's own bytes
    // would be unreachable, so the restore would land in a file nothing ever opens.
    const order: string[] = [];
    mockOpfs('absent', { sahPool: true });
    writeDatabaseFile.mockImplementation(async () => {
      order.push('write');
      return { staleSidecar: null };
    });
    disposeDatabase.mockImplementation(() => order.push('dispose'));

    await overwriteDatabaseFile(sqliteBytes());

    expect(order).toEqual(['write', 'dispose']);
  });

  it('still reports a sidecar the worker could not clear', async () => {
    mockOpfs('absent', { sahPool: true });
    writeDatabaseFile.mockResolvedValue({ staleSidecar: 'itemgubbins.sqlite3-journal' });

    expect(await overwriteDatabaseFile(sqliteBytes())).toEqual({ unfinished: true });
  });

  it.each([
    ['is stored all the same', true],
    ['is not stored', false],
  ])('says the truth when the worker fails and the new database %s', async (_, isStored) => {
    // An answer that never came must not cost the photos and the settings that belong to this database.
    mockOpfs('absent', { sahPool: true });
    const opfs = new SimulatedOpfs();
    opfs.write('itemgubbins.sqlite3', sqliteBytes(isStored ? 8192 : 4096));
    writeDatabaseFile.mockImplementation(async () => {
      opfs.install();
      throw new Error('The database worker did not answer.');
    });
    const restored = overwriteDatabaseFile(sqliteBytes());
    if (isStored) expect(await restored).toEqual({ unfinished: true });
    else await expect(restored).rejects.toThrow('did not answer');
  });

  it('does not call a database restored when a journal beside it cannot be applied', async () => {
    mockOpfs('absent', { sahPool: true });
    const opfs = new SimulatedOpfs();
    opfs.write('itemgubbins.sqlite3', sqliteBytes());
    opfs.write('itemgubbins.sqlite3-journal', 'left behind');
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(), repaired: false });
    writeDatabaseFile.mockImplementation(async () => {
      opfs.install();
      throw new Error('The database worker did not answer.');
    });
    await expect(overwriteDatabaseFile(sqliteBytes())).rejects.toThrow('did not answer');
    expect(readDatabaseFile).toHaveBeenCalled();
  });

  it('writes through the worker on a fresh install too — only it knows which VFS will boot', async () => {
    mockOpfs('absent');

    await overwriteDatabaseFile(sqliteBytes());

    expect(writeDatabaseFile).toHaveBeenCalledOnce();
  });

  it('has the VFS blank its own files before the purge terminates the worker', async () => {
    // A `removeEntry` on the pool directory can fail outright while the worker still holds a
    // sync access handle on every file in it — which would leave "erase everything" not erasing.
    const order: string[] = [];
    mockOpfs('absent', { sahPool: true });
    wipeDatabaseFiles.mockImplementation(async () => void order.push('wipe'));
    disposeDatabase.mockImplementation(() => order.push('dispose'));

    await hardResetLocalData();

    expect(order).toEqual(['wipe', 'dispose']);
  });

  it('still purges when the worker is too far gone to answer', async () => {
    const events = mockOpfs('absent', { sahPool: true });
    wipeDatabaseFiles.mockRejectedValue(new Error('The database driver was disposed.'));

    await hardResetLocalData();

    expect(events).toContain(`remove:${SAHPOOL_DIRECTORY}`);
  });
});

describe('the extraction rescues after a worker crash (issue #503)', () => {
  // These are the "get your data out" half of the screen. They used to take the driver as-is,
  // so a crashed worker — one of the main reasons a user is on this screen at all — failed
  // every one of them while the irreversible purge below replaced the worker and succeeded.

  it('downloads the .sqlite copy through a driver whose dead worker has been replaced', async () => {
    await downloadRawSqlite();

    expect(getRescueDatabaseDriver).toHaveBeenCalled();
    expect(downloadBlob).toHaveBeenCalledWith(expect.stringContaining('.sqlite'), expect.any(Blob));
  });

  it('downloads the file as it is stored when the database does not open', async () => {
    exportBinary.mockRejectedValueOnce(new Error('could not be repaired'));
    readDatabaseFile.mockResolvedValue({ bytes: sqliteBytes(4096), repaired: true });

    await downloadRawSqlite();
    expect((downloadBlob.mock.calls[0][1] as Blob).size).toBe(4096);

    // With nothing stored, the reason that it did not open is what the user needs to see.
    exportBinary.mockRejectedValueOnce(new Error('could not be repaired'));
    mockOpfs('absent');
    await expect(downloadRawSqlite()).rejects.toThrow('could not be repaired');
  });

  it.each([
    ['whole', {}, true],
    ['perhaps torn', { 'itemgubbins.sqlite3-journal': 'log' }, false],
  ])('copies the file from here when no worker can start (it is %s)', async (_, journal, repaired) => {
    const opfs = new SimulatedOpfs();
    for (const [name, text] of Object.entries({ 'itemgubbins.sqlite3': 'data', ...journal })) {
      opfs.write(name, text);
    }
    opfs.install();
    const dead = new Error('The database worker did not load.');
    exportBinary.mockRejectedValueOnce(dead);
    readDatabaseFile.mockRejectedValue(dead);

    expect(await downloadRawSqlite()).toEqual({ repaired });
    expect(await (downloadBlob.mock.calls[0][1] as Blob).text()).toBe('data');
    expect(await captureRestorePoint(anchorSave())).toEqual({ repaired });
  });

  it('exports the JSON dump through a driver whose dead worker has been replaced', async () => {
    await downloadJsonDump();

    expect(getRescueDatabaseDriver).toHaveBeenCalled();
    expect(downloadBlob).toHaveBeenCalledWith(
      expect.stringContaining('itemgubbins-safe-export-'),
      expect.any(Blob),
    );
  });
});

describe('isSqliteFile (§3 raw restore guard)', () => {
  it('accepts a buffer beginning with the SQLite 3 magic header', () => {
    expect(isSqliteFile(sqliteBytes(200))).toBe(true);
  });

  it('rejects a JSON file (wrong header)', () => {
    expect(isSqliteFile(new TextEncoder().encode('{"formatVersion":1}'))).toBe(false);
  });

  it('rejects a truncated file shorter than the header', () => {
    expect(isSqliteFile(new Uint8Array([0x53, 0x51, 0x4c]))).toBe(false);
  });
});

describe('clearLocalAppState', () => {
  it('deletes the sync folder store, under the current name and the former one', async () => {
    const deleteDatabase = vi.fn();
    vi.stubGlobal('indexedDB', { deleteDatabase });

    await clearLocalAppState();

    expect(deleteDatabase.mock.calls).toEqual([['itemgubbins-fs'], ['gubbins-fs']]);
  });
});
