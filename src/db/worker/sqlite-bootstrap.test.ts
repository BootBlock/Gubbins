/**
 * Which VFS the database opens on (issue #255).
 *
 * The primary `opfs` VFS only registers under cross-origin isolation, and on WebKit only from
 * Safari 17 — so iOS 16 (and anything a proxy strips the COOP/COEP headers from) used to hit a
 * blocking boot screen. It now falls back to `opfs-sahpool`, which needs neither.
 *
 * The rule these tests pin is not "prefer the primary" but "**follow the data**": whichever VFS
 * already holds this origin's database keeps holding it. Getting that wrong in either direction
 * is a data-loss bug rather than a preference — open a fresh pool while a real database sits in
 * the primary VFS and the user is shown an empty app they will start typing into.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const initModule = vi.hoisted(() => vi.fn());
vi.mock('@sqlite.org/sqlite-wasm', () => ({ default: initModule }));

import { SAHPOOL_DIRECTORY } from '../db-storage';
import { withCheckedStart } from './checked-start';
import { SimulatedOpfs } from '../../test/simulated-opfs';

// How a pool database is opened, repaired and adopted is tested against the real library, in
// `sqlite-bootstrap.pool.test.ts`. Here only the choice of VFS is.
vi.mock('./sah-pool', () => ({
  installSahPool: async (_sqlite3: unknown, directory: string) => await installSahPool(directory),
  openSahPoolDatabase: () => sahPoolDb,
}));

/** A stand-in database handle: the bootstrap only PRAGMAs and probes FTS5 through it. */
function fakeDb(label: string) {
  return {
    label,
    exec: vi.fn(),
    close: vi.fn(),
    selectValue: vi.fn(() => 1),
  };
}

const sahPoolDb = fakeDb('sahpool');
const primaryDb = fakeDb('opfs');
const installSahPool = vi.fn(async (_directory: string) => ({
  vfsName: 'opfs-sahpool',
  getFileNames: () => [],
}));

/** Configure the loaded module: `primaryVfs` mirrors sqlite-wasm registering `oo1.OpfsDb`. */
function stubSqlite(options: { primaryVfs: boolean; onOpen?: (flags: string) => void }) {
  initModule.mockResolvedValue({
    version: { libVersion: '3.53.0' },
    installOpfsSAHPoolVfs: () => {},
    oo1: options.primaryVfs
      ? {
          OpfsDb: function OpfsDb(_filename: string, flags: string) {
            options.onOpen?.(flags);
            return primaryDb;
          },
        }
      : {},
  });
}

/** Configure OPFS: which of the two stores this origin already has, if either. */
function stubOpfs(store: 'plain-database' | 'sahpool' | 'empty') {
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        getFileHandle: async () => {
          if (store !== 'plain-database') throw new DOMException('No such file.', 'NotFoundError');
          return { getFile: async () => new File([new Uint8Array(4096)], 'itemgubbins.sqlite3') };
        },
        getDirectoryHandle: async (name: string) => {
          if (store !== 'sahpool' || name !== SAHPOOL_DIRECTORY) {
            throw new DOMException('No such directory.', 'NotFoundError');
          }
          return { getDirectoryHandle: async () => ({ entries: async function* () {} }) };
        },
      }),
    },
  });
}

/** Re-import with the module-level caches (the loaded module, the installed pool) cleared. */
async function freshBootstrap() {
  vi.resetModules();
  return withCheckedStart(await import('./sqlite-bootstrap'));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

it('makes a new plain database when this build lost its own, and leaves the one of an old copy', async () => {
  const opened = vi.fn();
  stubSqlite({ primaryVfs: true, onOpen: opened });
  const opfs = new SimulatedOpfs();
  opfs.write('gubbins.sqlite3', 'typed later');
  opfs.install();
  vi.resetModules();
  const { checkLegacyAdoption, bootstrapDatabase } = await import('./sqlite-bootstrap');
  expect(await checkLegacyAdoption(true)).toBe('lost');
  await bootstrapDatabase('lost');
  expect(opened).toHaveBeenCalledExactlyOnceWith('c');
  expect(opfs.texts()).toEqual({ 'gubbins.sqlite3': 'typed later', 'itemgubbins.sqlite3.lock': '' });
});

describe('bootstrapDatabase — VFS selection', () => {
  it('opens the primary OPFS VFS where the browser provides it', async () => {
    stubSqlite({ primaryVfs: true });
    stubOpfs('empty');

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs');
    expect(installSahPool).not.toHaveBeenCalled();
  });

  it('falls back to opfs-sahpool where it does not — instead of refusing to start', async () => {
    // The iOS 16 case, and any browser whose COOP/COEP headers do not survive the network.
    stubSqlite({ primaryVfs: false });
    stubOpfs('empty');

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
    expect(installSahPool).toHaveBeenCalledWith(SAHPOOL_DIRECTORY);
  });

  it('keeps using the pool once one holds the data, even when isolation comes back', async () => {
    // Switching to the primary VFS here would open an *empty* database beside a full one.
    stubSqlite({ primaryVfs: true });
    stubOpfs('sahpool');

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
  });

  it('refuses to open a pool while the real database sits in the primary VFS', async () => {
    // The mirror image, and the more dangerous one: a fallback here would present an empty app
    // that the user then writes into, with their inventory still on disk and out of reach.
    stubSqlite({ primaryVfs: false });
    stubOpfs('plain-database');

    const { bootstrapDatabase } = await freshBootstrap();

    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
    expect(installSahPool).not.toHaveBeenCalled();
  });
});

it.each([
  ['adopts a plain database from before the rename', { 'gubbins.sqlite3': 'data' }],
  // The tab was closed after the copy. An old copy of the app would go on with the original.
  [
    'removes the original of an adoption that was cut off',
    { 'gubbins.sqlite3': 'data', 'itemgubbins.sqlite3': 'data' },
  ],
])('%s before it opens one', async (_, files) => {
  // Opened first, the old database would sit unseen beside a new and empty one.
  const opfs = new SimulatedOpfs();
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  opfs.install();
  let foundOnOpen: Record<string, string> | null = null;
  stubSqlite({
    primaryVfs: true,
    // The real one creates the file when there is none, so what it finds has to be read here.
    onOpen: () => (foundOnOpen = opfs.texts()),
  });

  const { bootstrapDatabase } = await freshBootstrap();
  expect((await bootstrapDatabase()).vfs).toBe('opfs');

  expect(foundOnOpen).toEqual({ 'itemgubbins.sqlite3': 'data', 'itemgubbins.sqlite3.lock': '' });
});

it.each([
  ['creates a database only on a device that has none', {}, 'c'],
  ['never creates one where this build has a database', { 'itemgubbins.sqlite3': 'data' }, 'w'],
  ['never creates one where it adopted a database', { 'gubbins.sqlite3': 'data' }, 'w'],
])('%s', async (_, files, expected) => {
  // A database that was found and is gone at the open must be an error, not a new and empty one.
  const opfs = new SimulatedOpfs();
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  opfs.install();
  const flags: string[] = [];
  stubSqlite({ primaryVfs: true, onOpen: (given) => flags.push(given) });

  await (await freshBootstrap()).bootstrapDatabase();

  expect(flags).toEqual([expected]);
});

it('never puts a former database over one that the page restores at the same moment', async () => {
  const database = (content: string) => `SQLite format 3\0${content}`;
  const seen = new Set<unknown>();
  for (let offset = -60; offset < 60; offset += 1) {
    const opfs = new SimulatedOpfs();
    opfs.write('gubbins.sqlite3', database('former'));
    let last: Promise<unknown> = Promise.resolve();
    const request = (_: string, work: () => Promise<unknown>) => (last = last.catch(() => {}).then(work));
    opfs.install({ locks: { request } });
    stubSqlite({ primaryVfs: true });
    vi.resetModules();
    const { bootstrapDatabase } = await import('./sqlite-bootstrap');
    const { withRestoreLock, writePlainDatabaseFile } = await import('../db-storage');

    // The start is the first of the two when the offset is negative.
    const start = () => bootstrapDatabase('former');
    const bytes = new TextEncoder().encode(database('restored'));
    const restore = () => withRestoreLock(() => writePlainDatabaseFile(bytes));
    const [first, second] = offset < 0 ? [start, restore] : [restore, start];
    const one = first();
    for (let tick = 0; tick < Math.abs(offset); tick += 1) await Promise.resolve();
    await Promise.all([one, second()]);
    const { 'gubbins.sqlite3': original, ...files } = opfs.texts();
    expect(files, `offset ${offset}`).toEqual({
      'itemgubbins.sqlite3': database('restored'),
      'itemgubbins.sqlite3.lock': '',
    });
    seen.add(original);
  }
  // The start came first in some, and adopted the former database. In the others it is still there.
  expect(seen).toEqual(new Set([undefined, database('former')]));
});

describe('two starts at the same moment, in a browser that gives no lock', () => {
  const database = (content: string) => `SQLite format 3\0${content}`;
  const LOCK = 'itemgubbins.sqlite3.lock';
  const refused = () => Promise.reject(new DOMException('Denied.', 'SecurityError'));
  const browsers = { 'refuses it': { locks: { request: refused } }, 'has none': { locks: undefined } };

  /** Wait for the lock file for no time at all, but let the other start go on. */
  const waitForNothing = () => {
    const { setTimeout } = globalThis;
    vi.stubGlobal('setTimeout', (work: () => void) => setTimeout(work));
  };

  it.each(
    Object.keys(browsers).flatMap((browser) =>
      (['every-form', 'none'] as const).flatMap((move) =>
        ['gubbins.sqlite3', 'itemgubbins.sqlite3.restored'].map((name) => [browser, move, name] as const),
      ),
    ),
  )('keep the only database when the browser %s (move: %s, from %s)', async (browser, move, name) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    waitForNothing();
    stubSqlite({ primaryVfs: true });
    vi.resetModules();
    const { bootstrapDatabase } = await import('./sqlite-bootstrap');
    for (let offset = 0; offset < 80; offset += 1) {
      const opfs = new SimulatedOpfs();
      opfs.move = move;
      opfs.write(name, database('only'));
      opfs.install(browsers[browser as keyof typeof browsers]);
      const start = () => bootstrapDatabase(name === 'gubbins.sqlite3' ? 'former' : 'current');
      const one = start();
      for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
      await Promise.all([one, start()]);
      expect(opfs.texts(), `offset ${offset}`).toEqual({
        'itemgubbins.sqlite3': database('only'),
        [LOCK]: '',
      });
    }
  });

  it('stop with a clear message when the other one does not let go, and change nothing', async () => {
    waitForNothing();
    const opened = vi.fn();
    stubSqlite({ primaryVfs: true, onOpen: opened });
    const opfs = new SimulatedOpfs();
    opfs.write('gubbins.sqlite3', database('only'));
    opfs.install({ locks: undefined });
    const root = await navigator.storage.getDirectory();
    const held = await (await root.getFileHandle(LOCK, { create: true })).createSyncAccessHandle();
    vi.resetModules();
    const { bootstrapDatabase } = await import('./sqlite-bootstrap');
    await expect(bootstrapDatabase('former')).rejects.toMatchObject({ code: 'MULTI_TAB_LOCKED' });
    expect(opened).not.toHaveBeenCalled();
    expect(opfs.texts()).toEqual({ 'gubbins.sqlite3': database('only'), [LOCK]: '' });

    held.close();
    expect((await bootstrapDatabase('former')).vfs).toBe('opfs');
  });

  it('go on when the browser cannot make the lock file', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    stubSqlite({ primaryVfs: true });
    const opfs = new SimulatedOpfs();
    opfs.write('gubbins.sqlite3', database('only'));
    opfs.install({ locks: undefined });
    const root = await navigator.storage.getDirectory();
    const handles = Object.getPrototypeOf(await root.getFileHandle('gubbins.sqlite3'));
    vi.spyOn(handles, 'createSyncAccessHandle').mockRejectedValue(new DOMException('', 'UnknownError'));
    vi.resetModules();
    const { bootstrapDatabase } = await import('./sqlite-bootstrap');
    expect((await bootstrapDatabase('former')).vfs).toBe('opfs');
  });
});

describe('resolveVfsTarget — where a restore must write', () => {
  it.each([
    ['plain-database', true, 'opfs'],
    ['sahpool', true, 'sahpool'],
    ['empty', true, 'opfs'],
    // A fresh install answers from what the browser can do, since nothing on disk can.
    ['empty', false, 'sahpool'],
  ] as const)('store %s with primary VFS %s → %s', async (store, primaryVfs, expected) => {
    stubSqlite({ primaryVfs });
    stubOpfs(store);

    const { resolveVfsTarget } = await freshBootstrap();

    expect(await resolveVfsTarget()).toBe(expected);
  });
});
