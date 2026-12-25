import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const hasWebLocks = vi.fn(() => true);
vi.mock('@/lib/env/feature-detection', () => ({
  hasWebLocks: () => hasWebLocks(),
}));

import { TAB_LOCK_OVERRIDE_KEY } from '@/lib/storage-keys';
import { acquireDatabaseTabLock, setTabLockOverride } from './tab-lock';

/** Stand-in for `navigator.locks` whose `request` we drive per test. */
function installLockManager(request: (...args: unknown[]) => Promise<unknown>): void {
  Object.defineProperty(navigator, 'locks', { value: { request }, configurable: true });
}

beforeEach(() => {
  hasWebLocks.mockReturnValue(true);
  sessionStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  sessionStorage.clear();
});

describe('acquireDatabaseTabLock — the guard fails closed', () => {
  it('denies when the Web Locks API is missing, rather than assuming sole ownership', async () => {
    hasWebLocks.mockReturnValue(false);

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(false);
    // Nothing to wait on: with no lock manager there is no release to observe.
    expect(outcome.acquired === false && outcome.reason).toBe('unavailable');
    expect(outcome.acquired === false && outcome.whenReleased).toBeNull();
  });

  it('denies when the lock manager itself errors', async () => {
    installLockManager(() => Promise.reject(new Error('lock manager unavailable')));

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(false);
    expect(outcome.acquired === false && outcome.reason).toBe('unavailable');
  });

  it('reports `held` — with a release signal — when another tab owns the database', async () => {
    let releaseOwner: (() => void) | null = null;
    installLockManager((_name, options, callback) => {
      const opts = options as { ifAvailable?: boolean };
      if (opts.ifAvailable) {
        // Owned elsewhere: the browser invokes the callback with a null lock.
        return Promise.resolve((callback as (lock: null) => void)(null));
      }
      // The queued blocking request settles only once the owner goes away.
      return new Promise((resolve) => {
        releaseOwner = () => resolve(undefined);
      });
    });

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(false);
    expect(outcome.acquired === false && outcome.reason).toBe('held');

    const whenReleased = outcome.acquired === false ? outcome.whenReleased : null;
    expect(whenReleased).not.toBeNull();

    const settled = vi.fn();
    void whenReleased?.then(settled);
    await Promise.resolve();
    expect(settled).not.toHaveBeenCalled();

    releaseOwner?.();
    await whenReleased;
    expect(settled).toHaveBeenCalled();
  });

  it('acquires when the lock is free', async () => {
    installLockManager((_name, _options, callback) =>
      Promise.resolve((callback as (lock: object) => unknown)({})),
    );

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(true);
    // Releasing must not throw — it settles the promise that holds the lock open.
    expect(() => outcome.acquired === true && outcome.handle.release()).not.toThrow();
  });
});

describe('a tab still running the build from before the rename', () => {
  /** What that build does: take its own lock if it can, and hold it for the life of the tab. */
  const OLD_LOCK = 'gubbins:db-tab';

  /** One lock manager for the whole origin, as the browser has. */
  function installSharedLocks() {
    const held = new Map<string, Promise<void>>();
    const run = (name: string, callback: (lock: object | null) => unknown) => {
      const result = Promise.resolve(callback({ name }));
      const settled = result.then(() => void held.delete(name));
      held.set(name, settled);
      return settled;
    };
    const request = async (
      name: string,
      { ifAvailable = false }: { ifAvailable?: boolean },
      callback: (lock: object | null) => unknown,
    ) => {
      if (held.has(name) && ifAvailable) return callback(null);
      while (held.has(name)) await held.get(name);
      return run(name, callback);
    };
    installLockManager(request as (...args: unknown[]) => Promise<unknown>);
    /** Open such a tab: a function that closes it, or `null` when it was refused. */
    return async (): Promise<(() => void) | null> => {
      let close: () => void = () => {};
      let refused = false;
      void request(OLD_LOCK, { ifAvailable: true }, (lock) => {
        refused = lock === null;
        return refused ? undefined : new Promise<void>((resolve) => (close = resolve));
      });
      await Promise.resolve();
      return refused ? null : close;
    };
  }

  it('is waited for, and does not cost this build’s own lock meanwhile', async () => {
    const openOldTab = installSharedLocks();
    const closeOldTab = (await openOldTab())!;

    const denied = await acquireDatabaseTabLock();
    expect(denied).toMatchObject({ acquired: false, reason: 'held' });

    closeOldTab();
    await (denied.acquired === false && denied.whenReleased);
    expect((await acquireDatabaseTabLock()).acquired).toBe(true);
  });

  it('cannot open the database while this build has it, and can once this tab closes', async () => {
    const openOldTab = installSharedLocks();
    const outcome = await acquireDatabaseTabLock();
    expect(outcome.acquired).toBe(true);
    expect(await openOldTab()).toBeNull();

    if (outcome.acquired) outcome.handle.release();
    await new Promise((resolve) => setTimeout(resolve));
    expect(await openOldTab()).not.toBeNull();
  });
});

describe('acquireDatabaseTabLock — the per-tab override', () => {
  it('lets a tab proceed after the user overrides a missing Web Locks API', async () => {
    hasWebLocks.mockReturnValue(false);
    setTabLockOverride();

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(true);
  });

  it('lets a tab proceed after the user overrides a lock-manager error', async () => {
    installLockManager(() => Promise.reject(new Error('lock manager unavailable')));
    setTabLockOverride();

    const outcome = await acquireDatabaseTabLock();

    expect(outcome.acquired).toBe(true);
  });

  it('records the override in sessionStorage only, so it dies with the tab', () => {
    setTabLockOverride();

    expect(sessionStorage.getItem(TAB_LOCK_OVERRIDE_KEY)).toBe('1');
    expect(localStorage.getItem(TAB_LOCK_OVERRIDE_KEY)).toBeNull();
  });
});
