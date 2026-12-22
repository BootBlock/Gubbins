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

import { LEGACY_SAHPOOL_DIRECTORY, SAHPOOL_DIRECTORY } from '../db-storage';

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
/** What each pool holds, by directory, so an adoption can be watched moving a file across. */
const poolFiles: Record<string, Map<string, Uint8Array>> = {};
const installOpfsSAHPoolVfs = vi.fn(async ({ directory }: { directory: string }) => ({
  vfsName: 'opfs-sahpool',
  getFileNames: () => [...(poolFiles[directory] ??= new Map()).keys()],
  exportFile: async (name: string) => poolFiles[directory].get(name),
  // The real one refuses bytes that are not a whole SQLite file, and so must this.
  importDb: async (name: string, bytes: Uint8Array) => {
    if (bytes.length < 512 || bytes.length % 512 !== 0) throw new Error('Byte array size is invalid');
    poolFiles[directory].set(name, bytes);
  },
  removeVfs: async () => {
    delete poolFiles[directory];
    return true;
  },
  OpfsSAHPoolDb: function OpfsSAHPoolDb() {
    return sahPoolDb;
  },
}));

/** Configure the loaded module: `primaryVfs` mirrors sqlite-wasm registering `oo1.OpfsDb`. */
function stubSqlite(options: { primaryVfs: boolean }) {
  initModule.mockResolvedValue({
    version: { libVersion: '3.53.0' },
    installOpfsSAHPoolVfs,
    oo1: options.primaryVfs
      ? {
          OpfsDb: function OpfsDb() {
            return primaryDb;
          },
        }
      : {},
  });
}

/** Configure OPFS: which of the two stores this origin already has, if either. */
function stubOpfs(store: 'plain-database' | 'sahpool' | 'legacy-sahpool' | 'empty') {
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        getFileHandle: async () => {
          if (store !== 'plain-database') throw new DOMException('No such file.', 'NotFoundError');
          return { getFile: async () => new File([new Uint8Array(4096)], 'itemgubbins.sqlite3') };
        },
        getDirectoryHandle: async (name: string) => {
          const present = { sahpool: SAHPOOL_DIRECTORY, 'legacy-sahpool': LEGACY_SAHPOOL_DIRECTORY };
          if (!(store in present) || name !== present[store as keyof typeof present]) {
            throw new DOMException('No such directory.', 'NotFoundError');
          }
          return {};
        },
      }),
    },
  });
}

/** Re-import with the module-level caches (the loaded module, the installed pool) cleared. */
async function freshBootstrap() {
  vi.resetModules();
  return await import('./sqlite-bootstrap');
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  for (const directory of Object.keys(poolFiles)) delete poolFiles[directory];
});

describe('bootstrapDatabase — VFS selection', () => {
  it('opens the primary OPFS VFS where the browser provides it', async () => {
    stubSqlite({ primaryVfs: true });
    stubOpfs('empty');

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs');
    expect(installOpfsSAHPoolVfs).not.toHaveBeenCalled();
  });

  it('falls back to opfs-sahpool where it does not — instead of refusing to start', async () => {
    // The iOS 16 case, and any browser whose COOP/COEP headers do not survive the network.
    stubSqlite({ primaryVfs: false });
    stubOpfs('empty');

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
    expect(installOpfsSAHPoolVfs).toHaveBeenCalledWith(
      expect.objectContaining({ directory: SAHPOOL_DIRECTORY }),
    );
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

    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'OPFS_UNAVAILABLE' });
    expect(installOpfsSAHPoolVfs).not.toHaveBeenCalled();
  });
});

describe('a fallback database from before the rename', () => {
  const OLD = '/gubbins.sqlite3';
  const CURRENT = '/itemgubbins.sqlite3';
  const DATA = new Uint8Array(1024).fill(7);

  beforeEach(() => {
    stubSqlite({ primaryVfs: true });
    stubOpfs('legacy-sahpool');
    poolFiles[LEGACY_SAHPOOL_DIRECTORY] = new Map([[OLD, DATA]]);
  });

  it('is copied into the current pool, and the old pool is then removed', async () => {
    const { bootstrapDatabase } = await freshBootstrap();

    // Still the pool, although this browser offers the primary VFS: that is where the data is.
    expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
    expect(poolFiles[SAHPOOL_DIRECTORY].get(CURRENT)).toEqual(DATA);
    expect(poolFiles[LEGACY_SAHPOOL_DIRECTORY]).toBeUndefined();
  });

  it('never replaces a database the current pool already holds', async () => {
    const current = new Uint8Array(512).fill(9);
    poolFiles[SAHPOOL_DIRECTORY] = new Map([[CURRENT, current]]);

    const { bootstrapDatabase } = await freshBootstrap();
    await bootstrapDatabase();

    expect(poolFiles[SAHPOOL_DIRECTORY].get(CURRENT)).toEqual(current);
    expect(poolFiles[LEGACY_SAHPOOL_DIRECTORY].get(OLD)).toEqual(DATA);
  });

  it('does not block the start when it is the empty file of an unfinished first run', async () => {
    poolFiles[LEGACY_SAHPOOL_DIRECTORY] = new Map([[OLD, new Uint8Array()]]);

    const { bootstrapDatabase } = await freshBootstrap();

    expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
    expect(poolFiles[LEGACY_SAHPOOL_DIRECTORY]).toBeUndefined();
  });

  it('stays where it is, and can still be exported, when its journal cannot be applied', async () => {
    sahPoolDb.exec.mockImplementationOnce(() => {
      throw new Error('disk I/O error');
    });

    const { bootstrapDatabase, readLegacyPoolDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'OPFS_UNAVAILABLE' });

    expect(poolFiles[SAHPOOL_DIRECTORY].has(CURRENT)).toBe(false);
    expect(await readLegacyPoolDatabase()).toEqual(DATA);
  });
});

it('adopts a plain database from before the rename before it opens one', async () => {
  // Opened first, the old database would sit unseen beside a new and empty one.
  stubSqlite({ primaryVfs: true });
  const files = new Map([['gubbins.sqlite3', 'data']]);
  vi.stubGlobal('navigator', {
    storage: {
      getDirectory: async () => ({
        getFileHandle: async (name: string) => {
          if (!files.has(name)) throw new DOMException('No such file.', 'NotFoundError');
          return {
            getFile: async () => new File([files.get(name)!], name),
            move: async (to: string) => {
              files.set(to, files.get(name)!);
              files.delete(name);
            },
          };
        },
      }),
    },
  });

  const { bootstrapDatabase } = await freshBootstrap();
  expect((await bootstrapDatabase()).vfs).toBe('opfs');

  expect([...files]).toEqual([['itemgubbins.sqlite3', 'data']]);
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
