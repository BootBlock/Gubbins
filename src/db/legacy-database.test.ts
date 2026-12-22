import { afterEach, describe, expect, it, vi } from 'vitest';
import { adoptLegacyDatabaseFile, findLegacyTab } from './legacy-database';
import { detectDbStorageLayout, readPlainDatabaseFile } from './db-storage';

/**
 * An OPFS root backed by a map. `movable` says whether handles can be renamed in place, which not
 * every browser offers. `failOn` makes one rename fail, to stand for a tab closed part-way.
 */
function stubOpfs(files: Record<string, string>, { movable = true, failOn = '' } = {}) {
  const store = new Map(Object.entries(files));
  const handle = (name: string) => ({
    getFile: async () => new File([store.get(name) ?? ''], name),
    createWritable: async () => {
      let staged: string | null = null;
      return {
        write: async (data: Blob) => {
          if (name === failOn) throw new Error('interrupted');
          staged = await data.text();
        },
        close: async () => void store.set(name, staged ?? ''),
        abort: async () => {},
      };
    },
    ...(movable && {
      move: async (to: string) => {
        if (to === failOn) throw new Error('interrupted');
        store.set(to, store.get(name) ?? '');
        store.delete(name);
      },
    }),
  });
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        getFileHandle: async (name: string, options?: { create?: boolean }) => {
          if (!store.has(name)) {
            if (!options?.create) throw new DOMException('No such file.', 'NotFoundError');
            store.set(name, '');
          }
          return handle(name);
        },
        getDirectoryHandle: async () => {
          throw new DOMException('No such directory.', 'NotFoundError');
        },
        removeEntry: async (name: string) => void store.delete(name),
      }),
    },
  });
  return store;
}

afterEach(() => vi.unstubAllGlobals());

describe('adoptLegacyDatabaseFile', () => {
  it.each([true, false])('renames the database and its journal (rename in place: %s)', async (movable) => {
    const store = stubOpfs({ 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' }, { movable });

    await adoptLegacyDatabaseFile();

    expect(Object.fromEntries(store)).toEqual({
      'itemgubbins.sqlite3': 'data',
      'itemgubbins.sqlite3-journal': 'log',
    });
  });

  it('never replaces a database this build already has', async () => {
    const files = { 'gubbins.sqlite3': 'old', 'itemgubbins.sqlite3': 'current' };
    const store = stubOpfs(files);

    await adoptLegacyDatabaseFile();

    expect(Object.fromEntries(store)).toEqual(files);
  });

  it('replaces the empty file a failed create leaves behind', async () => {
    const store = stubOpfs({ 'gubbins.sqlite3': 'data', 'itemgubbins.sqlite3': '' });

    await adoptLegacyDatabaseFile();

    expect(Object.fromEntries(store)).toEqual({ 'itemgubbins.sqlite3': 'data' });
  });

  it('does nothing on a device that never had the old build', async () => {
    const store = stubOpfs({});
    await adoptLegacyDatabaseFile();
    expect(store.size).toBe(0);
  });

  it.each([
    [true, 'itemgubbins.sqlite3-journal'],
    [true, 'itemgubbins.sqlite3'],
    [false, 'itemgubbins.sqlite3-journal'],
    [false, 'itemgubbins.sqlite3'],
  ])('finishes on the next boot when interrupted (in place: %s, at %s)', async (movable, failOn) => {
    const store = stubOpfs(
      { 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' },
      { movable, failOn },
    );
    await expect(adoptLegacyDatabaseFile()).rejects.toThrow('interrupted');
    // The database is what marks the work as still to do, so it must not have moved yet.
    expect(store.get('gubbins.sqlite3')).toBe('data');

    const resumed = stubOpfs(Object.fromEntries(store), { movable });
    await adoptLegacyDatabaseFile();

    expect(Object.fromEntries(resumed)).toEqual({
      'itemgubbins.sqlite3': 'data',
      'itemgubbins.sqlite3-journal': 'log',
    });
  });
});

it('counts a database under the old name as this origin’s database', async () => {
  // Otherwise a browser without isolation would open an empty fallback database beside it.
  stubOpfs({ 'gubbins.sqlite3': 'data' });
  expect(await detectDbStorageLayout()).toBe('opfs');
  // And Safe Mode, which copies this file before a restore, would find nothing to lose.
  expect(await (await readPlainDatabaseFile())?.text()).toBe('data');
});

describe('findLegacyTab', () => {
  function stubLocks(held: string[]) {
    const request = vi.fn(async (_name: string, callback: () => void) => callback());
    vi.stubGlobal('navigator', {
      locks: { query: async () => ({ held: held.map((name) => ({ name })) }), request },
    });
    return request;
  }

  it('waits on the old lock while a tab still holds it', async () => {
    const request = stubLocks(['gubbins:db-tab']);
    await (
      await findLegacyTab()
    )?.whenReleased;
    expect(request).toHaveBeenCalledWith('gubbins:db-tab', expect.any(Function));
  });

  it('is null when only this build holds a lock', async () => {
    stubLocks(['itemgubbins:db-tab']);
    expect(await findLegacyTab()).toBeNull();
  });
});
