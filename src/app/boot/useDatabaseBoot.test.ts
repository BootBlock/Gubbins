import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook, waitFor, cleanup } from '@testing-library/react';
import { useLabStore } from '@/state/stores/useLabStore';

const checkCriticalSupport = vi.fn(() => ({ supported: true, missing: [] as string[] }));
const checkIsolationSupport = vi.fn(() => ({ supported: true, missing: [] as string[] }));
vi.mock('@/lib/env/feature-detection', () => ({
  checkCriticalSupport: () => checkCriticalSupport(),
  checkIsolationSupport: () => checkIsolationSupport(),
}));

const diagnoseCriticalSupport = vi.fn(() =>
  Promise.resolve({ cause: 'browser-unsupported', missing: [], signals: {} }),
);
// `isolationIsSettled` is the real (pure) one: the gate's decision is exactly the pair
// "cause + settled", and mocking half of it would test nothing (issue #255).
vi.mock('@/lib/env/support-diagnosis', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/env/support-diagnosis')>()),
  diagnoseCriticalSupport: () => diagnoseCriticalSupport(),
}));

/** Signals for a page a service worker is controlling — i.e. isolation is not coming back. */
const SETTLED = { serviceWorkerApi: true, serviceWorkerActive: true, serviceWorkerControlling: true };

/** A registration that has not reached `active`, so the answer could still change (issue #260). */
const UNSETTLED = { serviceWorkerApi: true, serviceWorkerActive: false, serviceWorkerControlling: false };

const acquireDatabaseTabLock = vi.fn(() =>
  Promise.resolve({ acquired: true, handle: { release: () => {} } }),
);
vi.mock('@/db/tab-lock', () => ({
  acquireDatabaseTabLock: () => acquireDatabaseTabLock(),
}));

const bootDatabase = vi.fn(() => Promise.resolve({ driver: {}, migration: { from: 0, to: 1, applied: [] } }));
const countStoredItems = vi.fn(() => Promise.resolve(0));
const detectDbStorageLayout = vi.fn(() => Promise.resolve('none' as 'none' | 'opfs' | 'sahpool'));
const hasUnadoptedDatabase = vi.fn(() => Promise.resolve(false));
vi.mock('@/db/db-storage', () => ({
  detectDbStorageLayout: () => detectDbStorageLayout(),
  hasUnadoptedDatabase: () => hasUnadoptedDatabase(),
}));

const completeImageAdoption = vi.fn();
const undoImageAdoption = vi.fn(() => Promise.resolve());
const adoptLegacyImages = vi.fn(() =>
  Promise.resolve({ complete: completeImageAdoption, undo: undoImageAdoption }),
);
vi.mock('@/features/images/adopt-legacy-images', () => ({
  adoptLegacyImages: () => adoptLegacyImages(),
}));

const checkLegacyAdoption = vi.fn(() => Promise.resolve());
vi.mock('@/db/client', () => ({
  checkLegacyAdoption: () => checkLegacyAdoption(),
  bootDatabase: () => bootDatabase(),
  countStoredItems: () => countStoredItems(),
}));

vi.mock('@/state/stores/useStorageStore', () => ({
  useStorageStore: {
    getState: () => ({
      requestPersistence: () => Promise.resolve(true),
      startMonitoring: () => {},
    }),
  },
  // Boot installs this as the bulk-write Hard Stop (issue #200); the mock only has to exist.
  storageWriteGate: () => Promise.resolve(),
}));

import { useDatabaseBoot } from './useDatabaseBoot';
import { readDbPresence, writeDbPresence } from '@/db/db-presence';
import { waiveIsolation } from '@/lib/env/isolation-waiver';

afterEach(() => {
  cleanup();
  localStorage.clear();
  sessionStorage.clear();
  useLabStore.getState().resetLab();
  checkCriticalSupport.mockClear().mockReturnValue({ supported: true, missing: [] });
  checkIsolationSupport.mockClear().mockReturnValue({ supported: true, missing: [] });
  diagnoseCriticalSupport
    .mockClear()
    .mockResolvedValue({ cause: 'browser-unsupported', missing: [], signals: {} });
  acquireDatabaseTabLock.mockClear();
  adoptLegacyImages.mockClear();
  completeImageAdoption.mockClear();
  undoImageAdoption.mockClear();
  checkLegacyAdoption.mockClear();
  hasUnadoptedDatabase.mockClear().mockResolvedValue(false);
  bootDatabase.mockClear().mockResolvedValue({ driver: {}, migration: { from: 0, to: 1, applied: [] } });
  countStoredItems.mockClear().mockResolvedValue(0);
  detectDbStorageLayout.mockClear().mockResolvedValue('none');
});

/**
 * Cross-origin isolation is preferred, not required (issue #255): without it the database opens
 * on the `opfs-sahpool` VFS. The gate must therefore let an un-isolated browser *through* — but
 * not while isolation is merely on its way, because the fallback database a premature boot
 * creates is the one this origin would then be stuck with.
 */
describe('useDatabaseBoot — cross-origin isolation is preferred, not required', () => {
  it('boots on the fallback VFS when isolation is settled and not coming', async () => {
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-blocked',
      missing: [],
      signals: SETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(bootDatabase).toHaveBeenCalledTimes(1);
  });

  it('waits instead of booting while the header-injecting worker is still starting up', async () => {
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({ cause: 'isolation-pending', missing: [], signals: SETTLED });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('waits when a worker exists but has not activated — a slow first install looks identical', async () => {
    // The reading that must NOT commit this origin to the fallback VFS: the probe gives up after
    // a few seconds, which a first visit still precaching the app can easily exceed.
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-blocked',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('boots where no service worker exists to supply the headers at all', async () => {
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-blocked',
      missing: [],
      signals: { serviceWorkerApi: false, serviceWorkerActive: false, serviceWorkerControlling: false },
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(bootDatabase).toHaveBeenCalledTimes(1);
  });

  it('still blocks on a cause no VFS could survive', async () => {
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({ cause: 'site-data-blocked', missing: [], signals: SETTLED });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('blocks when there is no OPFS at all — the one thing neither VFS can do without', async () => {
    checkCriticalSupport.mockReturnValue({
      supported: false,
      missing: ['Origin Private File System (OPFS)'],
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });
});

/**
 * The gate used to answer from a single reading of an unfinished boot, and park on the screen it
 * produced (issue #260). Nothing then re-checked: recovery rested entirely on `coi-bootstrap.js`
 * reloading on `controllerchange`, and a session that had already spent its reload budget was
 * left on the boot screen until the tab was closed.
 */
describe('useDatabaseBoot — the wait for isolation has to end somewhere', () => {
  it('boots on the fallback once the wait shows isolation is not coming after all', async () => {
    // The recovery the one-shot reload could not give: the worker took control, no reload
    // followed, and the reading the gate re-takes is now final.
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport
      .mockResolvedValueOnce({ cause: 'isolation-pending', missing: [], signals: UNSETTLED })
      .mockResolvedValue({ cause: 'isolation-blocked', missing: [], signals: SETTLED });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(bootDatabase).toHaveBeenCalledTimes(1);
    // Re-read rather than re-used: parking on the first reading is the defect.
    expect(diagnoseCriticalSupport).toHaveBeenCalledTimes(2);
  });

  it('offers the fallback to the user when the wait ends with the question still open', async () => {
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() =>
      expect(result.current).toMatchObject({ status: 'unsupported', isolationWaivable: true }),
    );
    // Still not booted: the choice is the user's, because the fallback database this would
    // create is the one the origin must keep opening afterwards.
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('does not offer the fallback for a cause the fallback would not fix', async () => {
    // Blocked site data leaves nowhere to write at all, so "carry on without isolation" would
    // be an offer the gate cannot keep.
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'site-data-blocked',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() =>
      expect(result.current).toMatchObject({ status: 'unsupported', isolationWaivable: false }),
    );
  });

  it('does not wait at all for an origin already living on the fallback store', async () => {
    // The store it must keep opening is already chosen, so there is nothing for the wait to
    // decide — holding this user on a spinner would be a delay that changes nothing.
    detectDbStorageLayout.mockResolvedValue('sahpool');
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    // The reading it booted on is the one that stops a fresh origin dead, and the single
    // diagnosis proves no wait happened — a wait always re-reads on the way out.
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(diagnoseCriticalSupport).toHaveBeenCalledTimes(1);
  });

  it('never offers the fallback where the database is in the primary store', async () => {
    // The offer would be one the gate cannot keep: a plain OPFS database is unreachable from
    // the fallback VFS, which refuses rather than opening a second, empty one beside it. Taking
    // it would trade this screen's guidance for a database error the user cannot act on.
    detectDbStorageLayout.mockResolvedValue('opfs');
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() =>
      expect(result.current).toMatchObject({ status: 'unsupported', isolationWaivable: false }),
    );
  });

  it('ignores a waiver where the database is in the primary store', async () => {
    // A waiver made on some other screen must not carry this origin past the wait: the boot it
    // would let through cannot open the database it has.
    waiveIsolation();
    detectDbStorageLayout.mockResolvedValue('opfs');
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('still stops a fallback origin for a cause that is not about isolation', async () => {
    // Skipping the wait must not skip the *diagnosis*: a blocked script is a blocked script
    // whichever store this origin's database lives in, and the screen for it is the only place
    // that says so.
    detectDbStorageLayout.mockResolvedValue('sahpool');
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'scripts-blocked',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('unsupported'));
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it('does not strand the boot when the store cannot be read at all', async () => {
    // `readPlainDatabaseFile` rethrows anything that is not "absent" — a file locked by another
    // tab, an I/O error — and this call sits outside the try/catch that guards the open. An
    // escaping rejection would leave the gate on the starting screen with no reload, no
    // diagnosis and no offer: the exact dead end this change exists to remove.
    detectDbStorageLayout.mockRejectedValue(
      new DOMException('The file is locked.', 'NoModificationAllowedError'),
    );
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    // Read as `opfs`, the conservative answer: the screen appears, and the offer to open the
    // fallback — which could not reach a plain-OPFS database — is withheld.
    await waitFor(() =>
      expect(result.current).toMatchObject({ status: 'unsupported', isolationWaivable: false }),
    );
  });

  it('boots straight through once the user has waived the wait', async () => {
    // The waiver is the answer to the screen above, so a second boot must not ask again.
    waiveIsolation();
    checkIsolationSupport.mockReturnValue({ supported: false, missing: ['SharedArrayBuffer'] });
    diagnoseCriticalSupport.mockResolvedValue({
      cause: 'isolation-pending',
      missing: [],
      signals: UNSETTLED,
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(diagnoseCriticalSupport).not.toHaveBeenCalled();
  });
});

/**
 * A database that has vanished must not boot as a silent fresh install (issue #505). The two
 * cases reach this hook identically — nothing was on disk, so a clean v1 was built — and only
 * the marker outside the database can tell them apart.
 */
describe('useDatabaseBoot — a vanished database', () => {
  const SEEN_BEFORE = { version: 1, lastSeenAt: 1, lastKnownItems: 42, unacknowledgedLoss: null } as const;

  it('starts normally on a device that has never held a database', async () => {
    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
    // …and records the boot, so a *later* disappearance is detectable at all.
    expect(readDbPresence()?.lastSeenAt).toBeGreaterThan(0);
  });

  it('stops on the loss notice when a device that had a database had to build a new one', async () => {
    writeDbPresence(SEEN_BEFORE);

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('data-lost'));
    expect(result.current.status === 'data-lost' && result.current.loss).toMatchObject({
      lastSeenAt: 1,
      lastKnownItems: 42,
    });
  });

  it('keeps raising the notice until it is acknowledged, not just on the boot that found it', async () => {
    // The boot after the loss opens the empty database the previous one created, so nothing in
    // the migration report says anything is wrong any more.
    bootDatabase.mockResolvedValue({ driver: {}, migration: { from: 1, to: 1, applied: [] } });
    writeDbPresence({
      ...SEEN_BEFORE,
      unacknowledgedLoss: { detectedAt: 2, lastSeenAt: 1, lastKnownItems: 42 },
    });

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('data-lost'));
  });

  it('says nothing when the database was simply already there', async () => {
    bootDatabase.mockResolvedValue({ driver: {}, migration: { from: 1, to: 1, applied: [] } });
    writeDbPresence(SEEN_BEFORE);

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
  });

  it('records how much is here, for the notice a later boot might have to show', async () => {
    countStoredItems.mockResolvedValue(248);

    renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(readDbPresence()?.lastKnownItems).toBe(248));
  });

  it('still starts when the count fails — a figure for next time is not worth a failed boot', async () => {
    countStoredItems.mockRejectedValue(new Error('no such table: items'));

    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('ready'));
  });
});

describe('useDatabaseBoot — `schema-too-new` lab flag', () => {
  it('boots normally when the flag is off (default)', async () => {
    const { result } = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(result.current.status).toBe('ready'));
    expect(bootDatabase).toHaveBeenCalledTimes(1);
    expect(acquireDatabaseTabLock).toHaveBeenCalledTimes(1);
  });

  it('presents the schema-too-new error without opening the real database', async () => {
    useLabStore.getState().setFlag('schema-too-new', true);
    const { result } = renderHook(() => useDatabaseBoot());

    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(result.current.status === 'error' && result.current.error.code).toBe('SCHEMA_TOO_NEW');

    // Nothing on disk was touched: neither the tab lock nor the real database boot ran.
    expect(acquireDatabaseTabLock).not.toHaveBeenCalled();
    expect(bootDatabase).not.toHaveBeenCalled();
  });
});

describe('useDatabaseBoot — a database from before the rename', () => {
  it('retires the old settings and photo directory only once the database has opened', async () => {
    localStorage.setItem('gubbins:layout', 'old');
    localStorage.setItem('itemgubbins:layout', 'old');
    bootDatabase.mockRejectedValueOnce(new Error('locked'));
    const failed = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(failed.result.current.status).toBe('error'));
    expect(localStorage.getItem('gubbins:layout')).toBe('old');
    expect(completeImageAdoption).not.toHaveBeenCalled();

    const opened = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(opened.result.current.status).toBe('ready'));
    expect(localStorage.getItem('gubbins:layout')).toBeNull();
    expect(completeImageAdoption).toHaveBeenCalledOnce();
  });

  it('leaves the photos with the old build when its database cannot be adopted', async () => {
    checkLegacyAdoption.mockRejectedValueOnce(new Error('file is not a database'));
    const { result } = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(result.current.status).toBe('error'));

    expect(adoptLegacyImages).not.toHaveBeenCalled();
    expect(bootDatabase).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'gives the photos back after a failure only when the database is still the old build’s (%s)',
    async (unadopted) => {
      hasUnadoptedDatabase.mockResolvedValueOnce(true).mockResolvedValue(unadopted);
      // Without its database, an old copy of the app would take this marker for proof of a loss.
      localStorage.setItem('gubbins:db-presence', 'old');
      localStorage.setItem('itemgubbins:db-presence', 'copy');
      bootDatabase.mockRejectedValueOnce(new Error('the device is full'));
      const { result } = renderHook(() => useDatabaseBoot());
      await waitFor(() => expect(result.current.status).toBe('error'));

      expect(undoImageAdoption).toHaveBeenCalledTimes(unadopted ? 1 : 0);
      expect(localStorage.getItem('gubbins:db-presence')).toBe(unadopted ? 'old' : null);
      expect(completeImageAdoption).not.toHaveBeenCalled();
    },
  );

  it('takes back the marker of the old build before its database is adopted, once it is copied', async () => {
    localStorage.setItem('gubbins:db-presence', 'old');
    hasUnadoptedDatabase.mockResolvedValueOnce(true).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const seen: (string | null)[] = [];
    bootDatabase.mockImplementation(() => {
      seen.push(localStorage.getItem('gubbins:db-presence'));
      return Promise.reject(new Error('the migration failed'));
    });
    for (const copy of [false, true]) {
      if (copy) localStorage.setItem('itemgubbins:db-presence', 'copy');
      const { result } = renderHook(() => useDatabaseBoot());
      await waitFor(() => expect(result.current.status).toBe('error'));
    }
    expect(seen).toEqual(['old', null]);
  });

  it('leaves the marker of an old copy of the app that has a database of its own', async () => {
    localStorage.setItem('gubbins:db-presence', 'its own');
    localStorage.setItem('itemgubbins:db-presence', 'ours');
    bootDatabase.mockRejectedValueOnce(new Error('locked'));
    const { result } = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(result.current.status).toBe('error'));
    expect(localStorage.getItem('gubbins:db-presence')).toBe('its own');
  });

  it('moves the photos before the database, which is what an old copy of the app would sweep by', async () => {
    const { result } = renderHook(() => useDatabaseBoot());
    await waitFor(() => expect(result.current.status).toBe('ready'));

    const [images] = adoptLegacyImages.mock.invocationCallOrder;
    expect(images).toBeLessThan(bootDatabase.mock.invocationCallOrder[0]);
    // And under the lock that keeps an old copy of the app out.
    expect(images).toBeGreaterThan(acquireDatabaseTabLock.mock.invocationCallOrder[0]);
  });
});
