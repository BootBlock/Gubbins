// @vitest-environment node
/**
 * The fallback database, driven through the real sqlite-wasm module over a simulated OPFS.
 *
 * What these tests protect cannot be seen through a mock. Whether SQLite rolls a journal back
 * inside a pool, and what the library deletes when a pool does not open, are facts about the
 * library, and the user's only copy of their inventory depends on both.
 */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database, SAHPoolUtil } from '@sqlite.org/sqlite-wasm';
import type { StartPlan } from '../db-storage';
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { initBrowserSqlite } from '../../test/browser-sqlite';
import { withCheckedStart } from './checked-start';

/** Set to give the code under test a browser that offers the primary OPFS VFS as well. */
let openPrimary: (() => void) | null = null;

vi.mock('@sqlite.org/sqlite-wasm', () => ({
  default: async () => {
    const sqlite3 = await initBrowserSqlite();
    if (openPrimary) Object.assign(sqlite3.oo1, { OpfsDb: openPrimary });
    return sqlite3;
  },
}));

const OLD = { directory: '.gubbins-sahpool', database: '/gubbins.sqlite3' };
const CURRENT = { directory: '.itemgubbins-sahpool', database: '/itemgubbins.sqlite3' };
const ROWS = 400;
/** Smaller than the database, so that a write of it has a middle. */
const PIECE_BYTES = 16 * 1024;
/** Write the header that names a file in the pool in two parts, so that a write of a name has a middle. */
const SECTOR_BYTES = (length: number) => (length < 4096 ? 512 : Infinity);

let opfs: SimulatedOpfs;

beforeEach(() => {
  openPrimary = null;
  opfs = new SimulatedOpfs().install();
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A tab: its own copy of the module, over whatever `opfs` holds now. */
async function openPool({ directory }: { directory: string }): Promise<SAHPoolUtil> {
  const sqlite3 = await initBrowserSqlite();
  return sqlite3.installOpfsSAHPoolVfs({ directory, initialCapacity: 8 });
}

const fill = (db: Database, value: string) => {
  db.exec('BEGIN; CREATE TABLE IF NOT EXISTS items (id INTEGER PRIMARY KEY, name TEXT); DELETE FROM items;');
  for (let id = 1; id <= ROWS; id += 1) {
    db.exec({ sql: 'INSERT INTO items VALUES (?, ?);', bind: [id, `${value}-${id}-${'x'.repeat(200)}`] });
  }
  db.exec('COMMIT;');
};

/** Store a pool database as a build did, then close that build's tab. */
async function storePool(where: typeof OLD, value = 'saved'): Promise<void> {
  const db = new (await openPool(where)).OpfsSAHPoolDb(where.database);
  fill(db, value);
  db.close();
  opfs = opfs.clone().install();
}

/**
 * Store a pool database, then kill the tab while a transaction is part-way through writing it. The
 * page cache is too small for the change, so half of it is already in the database file.
 */
async function storeInterruptedPool(where: typeof OLD): Promise<void> {
  const db = new (await openPool(where)).OpfsSAHPoolDb(where.database);
  fill(db, 'saved');
  db.exec("PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'torn' || name;");
  opfs = opfs.clone().install();
}

/**
 * As {@link storeInterruptedPool}, in a database that has a small, old fault. `integrity_check`
 * reports it, but SQLite reads and writes every row.
 */
async function storeInterruptedFaultyPool(where: typeof OLD): Promise<void> {
  const db = new (await openPool(where)).OpfsSAHPoolDb(where.database);
  fill(db, 'saved');
  db.exec(`CREATE TABLE faulty (value); INSERT INTO faulty VALUES (NULL); PRAGMA writable_schema = ON;
    UPDATE sqlite_schema SET sql = 'CREATE TABLE faulty (value NOT NULL)' WHERE name = 'faulty';`);
  db.close();
  opfs = opfs.clone().install();

  const later = new (await openPool(where)).OpfsSAHPoolDb(where.database);
  expect(later.selectValue('PRAGMA integrity_check;')).not.toBe('ok');
  later.exec("PRAGMA cache_size = 2; BEGIN; UPDATE items SET name = 'torn' || name;");
  opfs = opfs.clone().install();
}

/**
 * Kill the tab during the very first write: before any of it reaches the database file, which is then
 * empty beside a complete journal, or part-way through.
 */
async function storeInterruptedFirstRun(
  where: typeof OLD,
  point: 'at the start' | 'part-way',
): Promise<void> {
  const tab = opfs;
  let killed: SimulatedOpfs | null = null;
  const db = new (await openPool(where)).OpfsSAHPoolDb(where.database);
  tab.failBefore = () => {
    if (!killed && slotsStarting(JOURNAL_MAGIC, tab).length > 0) killed = tab.clone();
    return false;
  };
  db.exec('PRAGMA cache_size = 2; BEGIN; CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT);');
  for (let id = 1; id <= ROWS; id += 1) {
    db.exec({ sql: 'INSERT INTO items VALUES (?, ?);', bind: [id, 'x'.repeat(200)] });
  }
  opfs = (point === 'at the start' ? killed! : tab.clone()).install();
}

/** Wait a short time where the code waits long. */
function hurry(): void {
  const { setTimeout: wait } = globalThis;
  vi.stubGlobal('setTimeout', (done: () => void, delay = 0) => wait(done, Math.min(delay, 5)));
}

/** How many rows of a copied-out database are the saved ones, or a fault when it cannot be read. */
async function savedRows(bytes: Uint8Array): Promise<unknown> {
  const { withMemoryDatabase } = await import('./memory-database');
  return withMemoryDatabase(await initBrowserSqlite(), { bytes, readOnly: true }, (db) =>
    db.selectValue("SELECT count(*) FROM items WHERE name LIKE 'saved-%';"),
  );
}

/** A fresh copy of the code under test, as a new worker would load it. */
async function freshBootstrap({ hadDatabase = false } = {}) {
  return withCheckedStart(await freshModule(), hadDatabase);
}

/** The same, to say to `bootstrapDatabase` which build has the database. */
async function freshModule() {
  vi.resetModules();
  return await import('./sqlite-bootstrap');
}

function expectSaved(db: Database, value = 'saved'): void {
  expect(db.selectValue('PRAGMA integrity_check;')).toBe('ok');
  expect(db.selectValue('SELECT count(*) FROM items;')).toBe(ROWS);
  expect(db.selectValue('SELECT count(*) FROM items WHERE name LIKE ?;', [`${value}-%`])).toBe(ROWS);
}

/** The whole worker, over whatever `opfs` holds now. Send it a request as the driver does. */
async function startWorker() {
  vi.resetModules();
  let receive: (event: { data: unknown }) => void = () => {};
  const replies: { ok: boolean; result?: unknown }[] = [];
  vi.stubGlobal('addEventListener', (_: string, listener: typeof receive) => (receive = listener));
  vi.stubGlobal('postMessage', (reply: (typeof replies)[number]) => replies.push(reply));
  await import('./database.worker');
  return async (request: {
    kind: string;
    sql?: string;
    bytes?: Uint8Array;
    expected?: StartPlan;
    hadDatabase?: boolean;
  }) => {
    const id = replies.length;
    receive({ data: { id, request } });
    await vi.waitFor(() => expect(replies).toHaveLength(id + 1), { timeout: 5000 });
    return replies[id];
  };
}

/** What the worker gives for a raw copy or a restore point. Call it after {@link freshBootstrap}. */
async function readStoredFile() {
  return await (await import('./db-file-store')).readDatabaseFile();
}

/** A whole database with every row named for `value`, as a user's restore file. */
async function databaseBytes(value: string, extraBytes = 0): Promise<Uint8Array> {
  const sqlite3 = await initBrowserSqlite();
  const db = new sqlite3.oo1.DB(':memory:');
  fill(db, value);
  if (extraBytes > 0) db.exec(`CREATE TABLE extra AS SELECT zeroblob(${extraBytes}) AS data;`);
  try {
    return sqlite3.capi.sqlite3_js_db_export(db.pointer!);
  } finally {
    db.close();
  }
}

/** Store the database in the primary VFS's form: a plain file, with a journal where there is one. */
async function storePlainFrom(where: typeof OLD): Promise<void> {
  const { readPoolFiles } = await import('../sahpool-files');
  const files = (await readPoolFiles(where.directory))!;
  opfs = new SimulatedOpfs().install();
  for (const [path, file] of files) opfs.write(path.slice(1), new Uint8Array(await file.arrayBuffer()));
}

/** What is on disk, short enough to compare and to print, without the empty file that stands in for a lock. */
const digest = ({ 'itemgubbins.sqlite3.lock': _, ...files } = opfs.files()): Record<string, string> =>
  Object.fromEntries(
    Object.entries(files).map(([path, bytes]) => [path, createHash('sha256').update(bytes).digest('hex')]),
  );

/** How a stored database begins, and a journal that is complete enough to be applied. */
const DATABASE_MAGIC = 'SQLite format 3';
const JOURNAL_MAGIC = '\xd9\xd5\x05\xf9\x20\xa1\x63\xd7';

/** The slot files whose contents begin with `magic`, after the header that the pool gives each one. */
const slotsStarting = (magic: string, tab = opfs): string[] =>
  Object.entries(tab.files())
    .filter(
      ([, bytes]) => Buffer.from(bytes.subarray(4096, 4096 + magic.length)).toString('latin1') === magic,
    )
    .map(([path]) => path);

/** The slot file that holds a database, which is not always the largest: a journal can be larger. */
const databaseSlot = () => slotsStarting(DATABASE_MAGIC)[0].split('/').pop()!;

describe('a fallback database from before the rename', () => {
  it('is copied into the current pool, and the old pool is then removed', async () => {
    await storePool(OLD);
    const { hasUnadoptedDatabase } = await import('../db-storage');
    expect(await hasUnadoptedDatabase()).toBe(true);
    const boot = await (await freshBootstrap()).bootstrapDatabase();
    expect(await hasUnadoptedDatabase()).toBe(false);

    expect(boot.vfs).toBe('opfs-sahpool');
    expectSaved(boot.db);
    expect(opfs.has(OLD.directory)).toBe(false);
  });

  it('is adopted into the pool although the browser offers the primary VFS', async () => {
    // Otherwise an empty database would open in the primary VFS, beside the one that holds the data.
    openPrimary = vi.fn(() => {
      throw new Error('opened a database in the primary VFS');
    }) as unknown as () => never;
    await storePool(OLD);
    const { bootstrapDatabase, checkLegacyAdoption } = await freshBootstrap();
    await checkLegacyAdoption();
    const boot = await bootstrapDatabase();

    expect(boot.sqlite3.oo1.OpfsDb).toBe(openPrimary);
    expect(boot.vfs).toBe('opfs-sahpool');
    expectSaved(boot.db);
    expect(opfs.has(OLD.directory)).toBe(false);
  });

  it('has an interrupted transaction rolled back before it is copied', async () => {
    await storeInterruptedPool(OLD);
    const boot = await (await freshBootstrap()).bootstrapDatabase();

    expectSaved(boot.db);
    expect(opfs.has(OLD.directory)).toBe(false);
  });

  it('is never touched when the current pool does not open', async () => {
    await storePool(CURRENT, 'current');
    const slot = databaseSlot();
    await storePool(OLD);
    const before = digest();
    opfs.unopenable.add(slot);

    await expect((await freshBootstrap()).bootstrapDatabase()).rejects.toMatchObject({
      code: 'DATABASE_UNREACHABLE',
    });

    expect(digest()).toEqual(before);
  });

  it('is adopted although one of its files cannot be opened for writing', async () => {
    await storePool(OLD);
    opfs.unopenable.add(databaseSlot());
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('stays where it is, and can still be exported, when it cannot be repaired', async () => {
    await storeInterruptedPool(OLD);
    const slot = `${OLD.directory}/.opaque/${databaseSlot()}`;
    // Damage the first page wherever it is stored: the journal keeps a copy of it to restore.
    for (const [path, stored] of Object.entries(opfs.files())) {
      for (let at = 0; (at = Buffer.from(stored.buffer).indexOf('SQLite format 3', at)) >= 0; at += 16) {
        stored.fill(0xff, at + 16, at + 100);
      }
      opfs.write(path, stored);
    }
    const bytes = opfs.files()[slot];
    const before = digest();

    const { bootstrapDatabase, checkLegacyAdoption } = await freshBootstrap();
    await expect(checkLegacyAdoption()).rejects.toThrow('file is not a database');
    await expect(bootstrapDatabase()).rejects.toThrow('file is not a database');

    expect(digest()).toMatchObject(before);
    const copy = (await readStoredFile())!;
    expect(copy.repaired).toBe(false);
    expect(Buffer.compare(copy.bytes, bytes.subarray(4096))).toBe(0);
  });

  it.each(['before the copy', 'before the old pool is removed'])(
    'is adopted on the next boot when this one is interrupted %s',
    async (point) => {
      await storePool(OLD);
      opfs.failBefore = (operation) =>
        point === 'before the copy' ? operation.startsWith('write') : operation === `remove ${OLD.directory}`;
      await (await freshBootstrap()).bootstrapDatabase().catch(() => {});

      opfs = opfs.clone().install();
      expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    },
  );

  /** Start on a stored old pool, and do `at` just before the original is removed. */
  async function adoptUntilRemoval(at: (tab: SimulatedOpfs, original: string) => boolean) {
    await storePool(OLD);
    const original = databaseSlot();
    const tab = opfs;
    tab.failBefore = (operation) => operation === `remove ${original}` && at(tab, original);
    return (await freshBootstrap()).bootstrapDatabase();
  }

  it('leaves only the copy when the tab is closed after the copy and before the original goes', async () => {
    // Two whole databases would stay for ever, and an old copy of the app would go on with the original.
    let killed: SimulatedOpfs | null = null;
    await adoptUntilRemoval((tab) => {
      killed ??= tab.clone();
      return false;
    });
    opfs = killed!.install();
    expect(slotsStarting(DATABASE_MAGIC)).toHaveLength(2);

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    expect(opfs.has(OLD.directory)).toBe(false);
  });

  it('stays the only database when it cannot be removed after the copy, and is adopted later', async () => {
    await expect(adoptUntilRemoval(() => true)).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
    opfs = opfs.clone().install();

    const { hasUnadoptedDatabase } = await import('../db-storage');
    expect(await hasUnadoptedDatabase()).toBe(true);
    expect(slotsStarting(DATABASE_MAGIC)).toHaveLength(1);

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    expect(opfs.has(OLD.directory)).toBe(false);
  });

  it.each([
    [
      'only a part of it is left',
      (tab: SimulatedOpfs, slot: string) => {
        const path = `${OLD.directory}/.opaque/${slot}`;
        tab.write(path, tab.files()[path].subarray(0, 8192));
      },
    ],
    ['it cannot be read any more', (tab: SimulatedOpfs, slot: string) => tab.unreadable.add(slot)],
  ])('leaves the copy in use when its removal fails and %s', async (_, damage) => {
    // The copy is then the only whole database, so it must not be the one that goes.
    const { db } = await adoptUntilRemoval((tab, slot) => {
      damage(tab, slot);
      return true;
    });
    expectSaved(db);
  });

  it('does not stop the database of this build when it cannot be read', async () => {
    await storePool(CURRENT);
    await storePool(OLD, 'typed later');
    const slot = slotsStarting(DATABASE_MAGIC).find((path) => path.startsWith(OLD.directory))!;
    opfs.unreadable.add(slot.split('/').pop()!);
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    expect(opfs.files()).toHaveProperty([slot]);
  });

  it('is kept, and this build keeps its own, when an old copy of the app changed it after the copy', async () => {
    // The same size, so only the content can tell them apart.
    await storePool(CURRENT, 'moved');
    await storePool(OLD);
    const before = digest();
    const old = Object.keys(before).filter((path) => path.startsWith(OLD.directory));

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db, 'moved');
    for (const path of old) expect(digest()[path]).toBe(before[path]);
    expect(old).not.toHaveLength(0);
  });

  it('refuses to start, and makes no empty database, when its copy is gone once the pool is open', async () => {
    await storePool(CURRENT);
    vi.resetModules();
    vi.doMock('./sah-pool', async (original) => {
      const actual = await original<typeof import('./sah-pool')>();
      const installSahPool: typeof actual.installSahPool = async (...given) => {
        const pool = await actual.installSahPool(...given);
        pool.unlink(CURRENT.database);
        return pool;
      };
      return { ...actual, installSahPool };
    });
    try {
      const { bootstrapDatabase } = await import('./sqlite-bootstrap');
      await expect(bootstrapDatabase()).rejects.toThrow(/was found, but it cannot be read now/);
    } finally {
      vi.doUnmock('./sah-pool');
    }
  });

  it('passes the check that runs before the photos move, which changes nothing in it', async () => {
    await storeInterruptedPool(OLD);
    const before = digest();
    await (await freshBootstrap()).checkLegacyAdoption();
    expect(digest()).toMatchObject(before);
  });

  it('fails that check when the current pool does not open', async () => {
    await storePool(CURRENT);
    const slot = databaseSlot();
    // Free the slot, as it is in a pool that never held a database.
    opfs.write(`${CURRENT.directory}/.opaque/${slot}`, new Uint8Array(4096));
    await storePool(OLD);
    opfs.unopenable.add(slot);
    await expect((await freshBootstrap()).checkLegacyAdoption()).rejects.toMatchObject({
      code: 'DATABASE_UNREACHABLE',
    });
  });

  it('is adopted whole beside the journal of a current database that never got its first write', async () => {
    await storePool(OLD);
    await storeInterruptedFirstRun(CURRENT, 'at the start');

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('is adopted on the next boot when the copy over an empty current database is cut off', async () => {
    await storePool(OLD);
    new (await openPool(CURRENT)).OpfsSAHPoolDb(CURRENT.database);
    opfs = opfs.clone().install();

    // The tab is killed while the copy is being written, so only half of it is there.
    const { bootstrapDatabase } = await freshBootstrap();
    const tab = opfs;
    let killed: SimulatedOpfs | null = null;
    tab.failBefore = () => {
      const copy = slotsStarting(DATABASE_MAGIC, tab).find((path) => path.startsWith(CURRENT.directory));
      if (copy && !killed) {
        const bytes = tab.files()[copy];
        killed = tab.clone();
        killed.write(copy, bytes.subarray(0, bytes.length / 2));
      }
      return false;
    };
    await bootstrapDatabase();

    opfs = killed!.install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('is adopted with an old fault that SQLite can read past', async () => {
    await storeInterruptedFaultyPool(OLD);
    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expect(db.selectValue("SELECT count(*) FROM items WHERE name LIKE 'saved-%';")).toBe(ROWS);
  });

  it('does not block the start when its first write was cut off part-way', async () => {
    await storeInterruptedFirstRun(OLD, 'part-way');
    const boot = await (await freshBootstrap()).bootstrapDatabase();
    expect(boot.db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
  });

  it('does not block the start when it is the empty file of an unfinished first run', async () => {
    new (await openPool(OLD)).OpfsSAHPoolDb(OLD.database);
    opfs = opfs.clone().install();

    const boot = await (await freshBootstrap()).bootstrapDatabase();
    expect(boot.db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
    expect(opfs.has(OLD.directory)).toBe(false);
  });
});

describe('a start while the empty pool of this build cannot be read', () => {
  /** A start that was closed after the check, and before the database moved. */
  async function storeCheckedPool(): Promise<void> {
    await storePool(OLD);
    await (await freshBootstrap()).checkLegacyAdoption();
    opfs = opfs.clone().install();
  }

  it('finds the former database, although that pool could not be read at first', async () => {
    await storeCheckedPool();
    const failOnce = () => vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
    const { checkLegacyAdoption, bootstrapDatabase, locateDatabaseHere } = await freshModule();
    failOnce();
    expect((await locateDatabaseHere())?.build).toBe('unknown');
    failOnce();
    // Never `current`, on which the photos would stay behind while the database moves.
    expect(await checkLegacyAdoption(false)).toBe('former');
    expectSaved((await bootstrapDatabase('former')).db);
  });

  it('gives a rescue its copy then, and does not adopt the database', async () => {
    await storeCheckedPool();
    const before = digest();
    const { openFormerCopy } = await freshModule();
    vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
    expectSaved((await openFormerCopy())!.db);
    expect(digest()).toMatchObject(before);
  });

  it.each([
    ['the pool', 'current'],
    ['the pool', null],
    ['the pool', undefined],
    ['a plain file', 'current'],
    ['a plain file', null],
    ['a plain file', undefined],
  ] as const)('does not adopt a database in %s when the check said %s', async (store, expected) => {
    if (store === 'the pool') await storeCheckedPool();
    else {
      await storePool(OLD);
      await storePlainFrom(OLD);
      openPrimary = vi.fn();
    }
    const before = digest();
    const { bootstrapDatabase } = await freshModule();
    await expect(bootstrapDatabase(expected)).rejects.toThrow(/not moved to itemGubbins yet/);
    expect(digest()).toMatchObject(before);
  });

  it.each(['the pool', 'a plain file'])(
    'makes no new database in %s when the one that the check found is gone',
    async (store) => {
      if (store === 'a plain file') openPrimary = vi.fn();
      const { bootstrapDatabase } = await freshModule();
      await expect(bootstrapDatabase('current')).rejects.toThrow(/was found, but it cannot be read now/);
      if (openPrimary) expect(openPrimary).not.toHaveBeenCalled();
      expect(slotsStarting(DATABASE_MAGIC)).toEqual([]);
    },
  );

  it.each(['an empty database', 'no database'])(
    'refuses when that pool has %s and a journal that never can be read',
    async (state) => {
      // To name this build then would open an empty database over the inventory.
      await storeCheckedPool();
      const { addPoolFile } = await import('../sahpool-files');
      if (state === 'an empty database') {
        await addPoolFile(CURRENT.directory, CURRENT.database, new Uint8Array());
      }
      await addPoolFile(CURRENT.directory, `${CURRENT.database}-journal`, new Uint8Array(512).fill(1));
      const { checkLegacyAdoption, loadSahPool } = await freshModule();
      const pool = await loadSahPool();
      const exportFile = pool.exportFile.bind(pool);
      pool.exportFile = async (name) => {
        if (name.endsWith('-journal')) throw new Error('a fault on the device');
        return exportFile(name);
      };
      await expect(checkLegacyAdoption(false)).rejects.toThrow(/cannot be read now/);
    },
  );

  it('starts a new database when that pool turns out to be empty, and there is no other', async () => {
    await storeCheckedPool();
    opfs.root.entries.delete(OLD.directory);
    const { checkLegacyAdoption, bootstrapDatabase } = await freshModule();
    vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
    expect(await checkLegacyAdoption(false)).toBeNull();
    const { db } = await bootstrapDatabase(null);
    expect(db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
  });

  it('refuses when that pool had a database, and shows none once it is open', async () => {
    await storePool(CURRENT);
    const { checkLegacyAdoption, loadSahPool } = await freshModule();
    const pool = await loadSahPool();
    pool.unlink(CURRENT.database);
    vi.spyOn(pool, 'getFileNames').mockImplementationOnce(() => {
      throw new Error('a fault on the device');
    });
    await expect(checkLegacyAdoption(false)).rejects.toThrow(/was found, but it cannot be read now/);
  });

  it.each(['offers', 'does not offer'])(
    'keeps a plain former database a plain file, where the browser %s the store for it',
    async (offers) => {
      await storePool(OLD);
      await storePlainFrom(OLD);
      // The pool of a first run that was cut off.
      await (await freshModule()).loadSahPool();
      opfs = opfs.clone().install();
      const opened = vi.fn(function () {
        return { exec: () => {}, close: () => {}, selectValue: () => 1 };
      });
      if (offers === 'offers') openPrimary = opened;
      const { bootstrapDatabase } = await freshModule();
      vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
      const start = bootstrapDatabase('former');
      if (offers === 'offers') {
        expect((await start).vfs).toBe('opfs');
        expect(opened).toHaveBeenCalledExactlyOnceWith(CURRENT.database, 'w');
        expect(slotsStarting(DATABASE_MAGIC)).toEqual([]);
        expect([...opfs.root.entries.keys()]).toContain('itemgubbins.sqlite3');
      } else {
        await expect(start).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
        expect([...opfs.root.entries.keys()].sort()).toEqual([
          CURRENT.directory,
          'gubbins.sqlite3',
          'itemgubbins.sqlite3.lock',
        ]);
        expect(slotsStarting(DATABASE_MAGIC)).toEqual([]);
      }
    },
  );

  it('still opens the database of this build when a file beside it cannot be read', async () => {
    await storePool(CURRENT);
    const { bootstrapDatabase, checkLegacyAdoption, loadSahPool } = await freshModule();
    const pool = await loadSahPool();
    const { exportFile } = pool;
    pool.exportFile = () => Promise.reject(new Error('a fault on the device'));
    expect(await checkLegacyAdoption(false)).toBe('current');
    pool.exportFile = exportFile;
    expectSaved((await bootstrapDatabase('current')).db);
  });

  it.each(['has a lock', 'has no lock'])(
    'keeps the plain file that the page restores at that moment, where the browser %s',
    async (browser) => {
      await storePool(OLD);
      await storePlainFrom(OLD);
      await (await freshModule()).loadSahPool();
      const start = opfs.clone();
      const restored = await databaseBytes('restored');
      openPrimary = function () {
        return { exec: () => {}, close: () => {}, selectValue: () => 1 };
      };
      hurry();
      for (let at = 0, events = 1; at < events; at += 1) {
        opfs = start.clone().install(browser === 'has a lock' ? {} : { locks: undefined });
        const slots = new Set(Object.keys(opfs.files()).map((path) => path.split('.opaque/')[1]));
        const { bootstrapDatabase, loadSqlite3 } = await freshModule();
        await loadSqlite3();
        const { withRestoreLock, writePlainDatabaseFile } = await import('../db-storage');
        let count = 0;
        let page: Promise<unknown> | undefined;
        /** The page begins at one of the moments at which the start reads, opens or changes a file. */
        const event = () => {
          if (count++ === at) page = withRestoreLock(() => writePlainDatabaseFile(restored));
        };
        let isRead = true;
        vi.spyOn(opfs.unreadable, 'has').mockImplementation((name) => {
          event();
          const fails = isRead && slots.has(name);
          if (fails) isRead = false;
          return fails;
        });
        vi.spyOn(opfs.unopenable, 'has').mockImplementation(() => (event(), false));
        opfs.failBefore = () => (event(), false);
        await bootstrapDatabase('former');
        expect(isRead).toBe(false);
        if (page) events = at + 2;
        await page;
        if (page) expect(opfs.files()['itemgubbins.sqlite3'], `event ${at}`).toEqual(restored);
      }
    },
  );

  it('refuses the check, and names no build, while the pool cannot be opened either', async () => {
    await storeCheckedPool();
    const slot = Object.keys(opfs.files())
      .find((path) => path.startsWith(`${CURRENT.directory}/`))!
      .split('/')
      .pop()!;
    opfs.unreadable.add(slot);
    opfs.unopenable.add(slot);
    const send = await startWorker();
    const code = 'DATABASE_UNREACHABLE';
    expect(await send({ kind: 'checkLegacyAdoption' })).toMatchObject({ ok: false, error: { code } });
    expect(await send({ kind: 'findDatabaseBuild' })).toMatchObject({ ok: false });
    expect(opfs.has(OLD.directory)).toBe(true);
  });
});

describe('a start after this build lost the database that it had', () => {
  it('makes a new one, and leaves the one that an old copy of the app made since', async () => {
    await storePool(OLD, 'typed later');
    const before = digest();
    const module = await freshModule();
    expect(await module.checkLegacyAdoption(true)).toBe('lost');
    const { db } = await module.bootstrapDatabase('lost');
    expect(db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
    db.exec('CREATE TABLE items (name);');
    expect(digest()).toMatchObject(before);

    opfs = opfs.clone().install();
    expect(await (await freshModule()).checkLegacyAdoption(true)).toBe('current');
  });

  it.each([
    ['only this build has', ['itemgubbins-images/a.webp'], 'former'],
    ['the old app has too', ['itemgubbins-images/a.webp', 'images/a.webp'], 'lost'],
    ['nobody has', ['itemgubbins-images/other.webp'], 'lost'],
  ])('says whose a former database is by a photo in it that %s', async (_, photos, plan) => {
    // A power cut undid the adoption, and not the record of it. The photos had moved before that.
    const db = new (await openPool(OLD)).OpfsSAHPoolDb(OLD.database);
    fill(db, 'saved');
    db.exec(`CREATE TABLE item_images (full_res_opfs_path); CREATE TABLE location_photos (full_res_opfs_path);
      INSERT INTO location_photos VALUES ('images/a.webp');`);
    db.close();
    for (const photo of photos) opfs.write(photo, 'photo');
    opfs = opfs.clone().install();
    const { checkLegacyAdoption, bootstrapDatabase } = await freshModule();
    expect(await checkLegacyAdoption(true)).toBe(plan);
    if (plan === 'former') expectSaved((await bootstrapDatabase('former')).db);
  });

  it.each(['at once', 'after one failed read'])('finds the one that only lost its name, %s', async (when) => {
    await storePool(CURRENT);
    const slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const bytes = opfs.files()[slot];
    bytes.fill(0, 0, 4096);
    opfs.write(slot, bytes);
    await storePool(OLD, 'typed later');
    const { bootstrapDatabase } = await freshBootstrap({ hadDatabase: true });
    // Then the check itself opens the pool.
    if (when !== 'at once') vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
    expectSaved((await bootstrapDatabase()).db);
  });

  it('refuses to adopt the other one when the pool had a database and shows none once it is open', async () => {
    // Nothing recorded that this build had one, because site data was full.
    await storePool(CURRENT);
    await storePool(OLD, 'typed later');
    const { checkLegacyAdoption, loadSahPool } = await freshModule();
    const pool = await loadSahPool();
    pool.unlink(CURRENT.database);
    vi.spyOn(pool, 'getFileNames').mockImplementationOnce(() => {
      throw new Error('a fault on the device');
    });
    await expect(checkLegacyAdoption(false)).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
  });

  it.each(['cannot be read at first', 'had no name', 'is that of an old copy of the app'])(
    'says that a database is there when the pool does not open, and the database %s',
    async (state) => {
      const isOther = state.startsWith('is that');
      if (!isOther) await storePool(CURRENT);
      const slot = !isOther && databaseSlot();
      if (state === 'had no name') {
        const path = `${CURRENT.directory}/.opaque/${slot}`;
        const bytes = opfs.files()[path];
        bytes.fill(0, 0, 4096);
        opfs.write(path, bytes);
      }
      if (isOther) {
        await storePool(OLD, 'typed later');
        opfs.quota = Object.values(opfs.files()).reduce((total, each) => total + each.byteLength, 0);
      } else {
        const other = Object.keys(opfs.files())
          .filter((path) => path.startsWith(CURRENT.directory))
          .map((path) => path.split('/').pop()!)
          .find((name) => name !== slot)!;
        opfs.unopenable.add(other);
      }
      const { checkLegacyAdoption, bootstrapDatabase } = await freshModule();
      const start = async () => {
        if (state.startsWith('cannot')) vi.spyOn(opfs.unreadable, 'has').mockReturnValueOnce(true);
        await bootstrapDatabase(await checkLegacyAdoption(isOther));
      };
      await expect(start()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
    },
  );

  it('does not adopt the other one after the library emptied a damaged database', async () => {
    await storePool(CURRENT);
    opfs.write(`${CURRENT.directory}/.opaque/${databaseSlot()}`, new Uint8Array(4096));
    await storePool(OLD, 'typed later');
    const { db } = await (await freshBootstrap({ hadDatabase: true })).bootstrapDatabase();
    expect(db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
    expect(slotsStarting(DATABASE_MAGIC).some((path) => path.startsWith(OLD.directory))).toBe(true);
  });
});

describe('the current fallback database', () => {
  it('is not deleted when one of its files cannot be opened, and opens on the next try', async () => {
    await storePool(CURRENT);
    const before = digest();
    opfs.unopenable.add(databaseSlot());

    const { bootstrapDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });
    expect(digest()).toEqual(before);

    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('can be opened in the same worker after the pool could not be given its last slots', async () => {
    // An install that was cut off part-way leaves fewer slots than a database needs.
    await (await openPool(CURRENT)).reduceCapacity(5);
    opfs = opfs.clone().install();
    let refuse = true;
    let slots = 0;
    const prototype = globalThis.FileSystemFileHandle.prototype;
    const open = prototype.createSyncAccessHandle;
    prototype.createSyncAccessHandle = function () {
      // The probe file and the three slots open, and then the first new slot does not.
      if (refuse && (slots += 1) > 4) return Promise.reject(new Error('the device is full'));
      return open.call(this);
    };
    try {
      const { bootstrapDatabase } = await freshBootstrap();
      await expect(bootstrapDatabase()).rejects.toThrow('the device is full');
      refuse = false;
      expect((await bootstrapDatabase()).vfs).toBe('opfs-sahpool');
    } finally {
      prototype.createSyncAccessHandle = open;
    }
  });

  it('can be copied out and opened in the same worker after one of its files could not be opened', async () => {
    await storePool(CURRENT);
    opfs.unopenable.add(databaseSlot());
    opfs.slowToOpen = true;
    const { bootstrapDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });

    opfs.unopenable.clear();
    const { readDatabaseFile } = await import('./db-file-store');
    expect(await savedRows((await readDatabaseFile())!.bytes)).toBe(ROWS);
    expectSaved((await bootstrapDatabase()).db);
  });

  it('gets the slots that it is short of, so that it can be written to', async () => {
    await storePool(CURRENT);
    const free = Object.entries(opfs.files()).filter(([, bytes]) => bytes[0] === 0);
    for (const [path] of free) opfs.remove(path);

    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    db.exec("UPDATE items SET name = 'x' || name;");
    expect(Object.keys(digest())).toHaveLength(8);
  });

  it('opens although the device has no room for the slots that it is short of', async () => {
    await storePool(CURRENT);
    const free = Object.entries(opfs.files()).filter(([, bytes]) => bytes[0] === 0);
    for (const [path] of free) opfs.remove(path);
    opfs.quota = Object.values(opfs.files()).reduce((total, each) => total + each.byteLength, 0);

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it.each(['first', 'last'])('is the one written last of two with its name, listed %s', async (place) => {
    // The library opens the one that it lists last. A user would work in the older database.
    await storePool(CURRENT, 'older');
    let slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const older = opfs.files()[slot];
    await storePool(CURRENT);
    const added = `${CURRENT.directory}/.opaque/listed-last`;
    if (place === 'first') {
      opfs.write(added, older);
    } else {
      opfs.write(added, opfs.files()[slot]);
      opfs.write(slot, older);
      slot = added;
    }
    opfs.touch(slot);

    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expectSaved(db);
    db.close();
    expect(slotsStarting(DATABASE_MAGIC)).toEqual([slot]);
  });

  it('is the one that its journal belongs to when two files in the pool have its name', async () => {
    // The library had the last one open, and the journal of that one can make the other a damaged file.
    await storePool(CURRENT, 'other');
    const slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const other = opfs.files()[slot];
    await storeInterruptedPool(CURRENT);
    const added = `${CURRENT.directory}/.opaque/listed-last`;
    opfs.write(added, opfs.files()[slot]);
    opfs.write(slot, other);
    opfs.touch(slot);

    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('opens although a second file with its name cannot be removed, when the library takes the first', async () => {
    await storePool(CURRENT, 'older');
    const slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const older = opfs.files()[slot];
    await storePool(CURRENT);
    const added = `${CURRENT.directory}/.opaque/listed-last`;
    opfs.write(added, opfs.files()[slot]);
    opfs.write(slot, older);
    opfs.touch(added);
    const name = slot.split('/').pop()!;
    opfs.failBefore = (operation) => operation === `write ${name}`;
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);

    // The other way round it would open the older one, so it refuses.
    opfs = opfs.clone().install();
    opfs.touch(slot);
    opfs.failBefore = (operation) => operation === 'write listed-last';
    await expect((await freshBootstrap()).bootstrapDatabase()).rejects.toThrow(/interrupted/);
  });

  it('has an interrupted transaction rolled back when it is opened', async () => {
    await storeInterruptedPool(CURRENT);
    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expectSaved(db);

    // And it goes on being used: the change is in the VFS, so writing has to work too.
    fill(db, 'later');
    expectSaved(db, 'later');
  });

  it('is copied out whole for a restore point, with an interrupted transaction rolled back', async () => {
    await storeInterruptedPool(CURRENT);
    await freshBootstrap();
    const { readDatabaseFile } = await import('./db-file-store');
    const { verifySqliteBinary } = await import('./verify-binary');

    const copy = (await readDatabaseFile())!;
    expect(copy.repaired).toBe(true);
    expect(await verifySqliteBinary(copy.bytes)).toMatchObject({ ok: true });
  });

  it.each([
    ['the pool', async () => {}],
    [
      'a plain file',
      async () => {
        await storePlainFrom(CURRENT);
        expect(Object.keys(opfs.files())).toContain('itemgubbins.sqlite3-journal');
      },
    ],
  ])('is rolled back in a copy from %s, although it also has an old fault', async (_, arrange) => {
    await storeInterruptedFaultyPool(CURRENT);
    await arrange();
    await freshBootstrap();
    const { readDatabaseFile } = await import('./db-file-store');

    const copy = (await readDatabaseFile())!;
    expect(copy.repaired).toBe(true);
    expect(await savedRows(copy.bytes)).toBe(ROWS);
  });

  it.each([
    ['a plain file', () => opfs.write('gubbins.sqlite3', 'SQLite format 3')],
    ['a pool', () => storePool(OLD, 'typed later')],
  ])('wins over a new database that an old copy of the app made later, in %s', async (_, makeOld) => {
    await storePool(CURRENT);
    await makeOld();
    const old = Object.entries(digest()).filter(([path]) => !path.startsWith(CURRENT.directory));

    // So nothing of this build's, such as the photos, is given back to that copy of the app.
    const { hasUnadoptedDatabase } = await import('../db-storage');
    expect(await hasUnadoptedDatabase()).toBe(false);

    const boot = await (await freshBootstrap()).bootstrapDatabase();

    expect(boot.vfs).toBe('opfs-sahpool');
    expectSaved(boot.db);
    // And whatever the user typed there is kept.
    expect(digest()).toMatchObject(Object.fromEntries(old));
  });
});

describe('a rescue copy of a database that could not be adopted', () => {
  it('is the old database, not the empty file of the current pool beside it', async () => {
    await storePool(OLD);
    new (await openPool(CURRENT)).OpfsSAHPoolDb(CURRENT.database);
    opfs = opfs.clone().install();
    await freshBootstrap();

    expect(await savedRows((await readStoredFile())!.bytes)).toBe(ROWS);
  });

  it.each([OLD, CURRENT])(
    'is made from $directory although the current pool cannot be opened',
    async (where) => {
      await storePool(CURRENT);
      const slot = databaseSlot();
      if (where === OLD) opfs.write(`${CURRENT.directory}/.opaque/${slot}`, new Uint8Array(4096));
      if (where === OLD) await storePool(OLD);
      opfs.unopenable.add(slot);
      const { bootstrapDatabase } = await freshBootstrap();
      await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });

      expect(await savedRows((await readStoredFile())!.bytes)).toBe(ROWS);
    },
  );

  it('can be read by the other exports without adopting it, and cannot be changed', async () => {
    await storeInterruptedPool(OLD);
    const before = digest();
    const { openFormerCopy } = await freshBootstrap();
    const { db } = (await openFormerCopy())!;

    expectSaved(db);
    expect(() => db.exec('DELETE FROM items;')).toThrow(/readonly/);
    db.close();
    expect(digest()).toEqual(before);
  });

  it('is what every request but the start reads, so that the photos never stay behind', async () => {
    await storePool(OLD);
    const before = digest();
    const send = await startWorker();
    const count = { kind: 'query', sql: 'SELECT count(*) AS n FROM items;' };

    expect(await send(count)).toMatchObject({ ok: true, result: [{ n: ROWS }] });
    expect(await send({ kind: 'exportBinary' })).toMatchObject({ ok: true });
    expect(await send({ kind: 'execute', sql: 'DELETE FROM items;' })).toMatchObject({ ok: false });
    expect(digest()).toEqual(before);

    expect(await send({ kind: 'init', expected: 'former' })).toMatchObject({ ok: true });
    expect(opfs.has(OLD.directory)).toBe(false);
    expect(await send(count)).toMatchObject({ ok: true, result: [{ n: ROWS }] });
  });

  it('is named by the worker, which holds the pool that the page cannot read', async () => {
    // The page could not say which build has the database, and the photos would then not go back.
    await storePool(OLD);
    opfs.refusesHeldFiles = true;
    const send = await startWorker();
    const { locateDatabase } = await import('../db-storage');

    expect(await send({ kind: 'findDatabaseBuild' })).toMatchObject({ ok: true, result: 'former' });
    expect(await send({ kind: 'checkLegacyAdoption' })).toMatchObject({ ok: true, result: 'former' });
    // The check opened the current pool, and holds it.
    expect((await locateDatabase())?.build).toBe('unknown');
    expect(await send({ kind: 'findDatabaseBuild' })).toMatchObject({ ok: true, result: 'former' });

    expect(await send({ kind: 'init', expected: 'former' })).toMatchObject({ ok: true });
    expect(await send({ kind: 'findDatabaseBuild' })).toMatchObject({ ok: true, result: 'current' });
    expect(await send({ kind: 'checkLegacyAdoption' })).toMatchObject({ ok: true, result: 'current' });
  });

  it('is not named on a device that has no database', async () => {
    const send = await startWorker();
    expect(await send({ kind: 'findDatabaseBuild' })).toMatchObject({ ok: true, result: null });
    expect(await send({ kind: 'checkLegacyAdoption' })).toMatchObject({ ok: true, result: null });
  });

  it('is not needed once this build has the database', async () => {
    await storePool(CURRENT);
    expect(await (await freshBootstrap()).openFormerCopy()).toBeNull();
  });
});

describe('a restore', () => {
  // A stop before each change that the restore makes, from the interrupted database it replaces.
  it.each([
    'the pool',
    'the pool, which the device writes in pieces',
    'the pool, where a name can be half written',
    'a plain file',
  ])('into %s leaves one whole database wherever it is stopped', async (store) => {
    await storeInterruptedPool(CURRENT);
    if (store === 'a plain file') await storePlainFrom(CURRENT);
    // Then a stop can leave the first part of the new database, which must not have its name yet.
    if (store.endsWith('pieces')) opfs.pieceBytes = PIECE_BYTES;
    // And then the file that was being named has no name, and the library discards it.
    if (store.endsWith('half written')) opfs.pieceBytes = SECTOR_BYTES;
    const start = opfs;
    const restored = await databaseBytes('restored');

    const run = async (at: number) => {
      opfs = start.clone().install();
      const tab = opfs;
      let killed: SimulatedOpfs | null = null;
      let count = 0;
      tab.failBefore = () => {
        if (count++ === at) killed = tab.clone();
        return false;
      };
      await freshBootstrap();
      await (await import('./db-file-store')).writeDatabaseFile(restored);
      opfs = (killed ?? tab.clone()).install();

      await freshBootstrap();
      const names = async () => {
        const { withMemoryDatabase } = await import('./memory-database');
        return withMemoryDatabase(
          await initBrowserSqlite(),
          { bytes: (await readStoredFile())!.bytes, readOnly: true },
          (db) => [
            db.selectValue('PRAGMA integrity_check;'),
            ...db.selectValues("SELECT DISTINCT substr(name, 1, instr(name, '-') - 1) FROM items;"),
          ],
        );
      };
      const copy = await names();
      if (store !== 'a plain file') {
        // The rescue copy and the next start must agree on which of the two it is.
        const { db } = await (await freshBootstrap()).bootstrapDatabase();
        expectSaved(db, copy[1] as string);
      } else {
        await (await import('../db-storage')).finishPlainRestore();
        expect(await names()).toEqual(copy);
        expect(opfs.has('itemgubbins.sqlite3.restored')).toBe(false);
      }
      return { copy, changes: count };
    };

    const whole = await run(-1);
    expect(whole.copy).toEqual(['ok', 'restored']);
    expect(whole.changes).toBeGreaterThan(3);
    const seen = new Set<unknown>();
    for (let at = 0; at < whole.changes; at += 1) {
      const { copy } = await run(at);
      expect(copy).toHaveLength(2);
      expect(copy[0]).toBe('ok');
      expect(['saved', 'restored']).toContain(copy[1]);
      seen.add(copy[1]);
    }
    expect(seen).toEqual(new Set(['saved', 'restored']));
  });

  /** The values that the rows are named for, or a fault: exactly one value means one whole database. */
  const NAMES = "SELECT DISTINCT substr(name, 1, instr(name, '-') - 1) AS name FROM items;";
  const sizeOf = (files: Record<string, Uint8Array>) =>
    Object.values(files).reduce((total, bytes) => total + bytes.byteLength, 0);

  it('needs room for the new database only once, and a failed one changes nothing', async () => {
    await storePool(CURRENT);
    const restored = await databaseBytes('restored');
    // Less room than two copies of the new database need, beside the present one.
    opfs.quota = sizeOf(opfs.files()) + restored.byteLength + 20_000;
    const start = opfs.clone();
    let send = await startWorker();
    expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: true });
    // The database that it replaced is gone at once, and not at the next start.
    expect(slotsStarting(DATABASE_MAGIC)).toHaveLength(1);
    expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'restored' }] });

    opfs = start.clone().install();
    opfs.quota = sizeOf(opfs.files()) + 20_000;
    // The first piece of the new database fits, so there is room to give back.
    opfs.pieceBytes = PIECE_BYTES;
    send = await startWorker();
    const before = sizeOf(opfs.files());
    expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: false });
    // It gives back the room that it took, except for the header of a slot that is free again.
    expect(sizeOf(opfs.files()) - before).toBeLessThanOrEqual(4096);
    expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'saved' }] });
    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it.each([
    ['', Infinity],
    [' of a piece', PIECE_BYTES],
    [' of half a name', SECTOR_BYTES],
    [' and the next', Infinity, 2],
  ])('leaves one whole database, which later work goes to, wherever one write%s fails', async (...row) => {
    const [, piece, failures = 1] = row;
    await storeInterruptedPool(CURRENT);
    opfs.pieceBytes = piece;
    const start = opfs;
    const restored = await databaseBytes('restored');
    const seen = new Set<unknown>();
    let changes = Infinity;
    for (let at = 0; at <= changes; at += 1) {
      opfs = start.clone().install();
      const send = await startWorker();
      let count = 0;
      opfs.failBefore = () => {
        count += 1;
        return count > at && count <= at + failures;
      };
      const reply = await send({ kind: 'writeDatabaseFile', bytes: restored });
      if (count <= at) changes = count;
      opfs.failBefore = () => false;

      // The same worker goes on, and the user changes what it shows.
      expect(await send({ kind: 'init' }), `write ${at}`).toMatchObject({ ok: true });
      const shown = (await send({ kind: 'query', sql: NAMES })).result as { name: string }[];
      expect(shown).toHaveLength(1);
      if (reply.ok) expect(shown).toEqual([{ name: 'restored' }]);
      seen.add(shown[0].name);
      const update = "UPDATE items SET name = 'newer-' || id;";
      expect(await send({ kind: 'execute', sql: update })).toMatchObject({ ok: true });

      opfs = opfs.clone().install();
      const { db } = await (await freshBootstrap()).bootstrapDatabase();
      expect(db.selectValues(NAMES), `the start after a failure at write ${at}`).toEqual(['newer']);
    }
    expect(changes).toBeGreaterThan(3);
    expect(seen).toEqual(new Set(['saved', 'restored']));
  });

  /** Room for the restored database beside the present one, and not for two copies of the restored one. */
  const LARGER_BYTES = 300_000;
  const roomForOne = (files: Record<string, Uint8Array>, restored: Uint8Array) =>
    sizeOf(files) + restored.byteLength + 20_000;

  it.each([
    'has room for a copy',
    'has no room for a copy',
    'has no room for a copy, beside the database of an old copy of the app',
  ])(
    'leaves one whole database when two starts in a row are stopped, on a device that %s',
    async (device) => {
      await storePool(CURRENT);
      if (device.endsWith('the app')) await storePool(OLD, 'former');
      const restored = await databaseBytes('restored', LARGER_BYTES);
      // A stop can then leave a file that was being named with no name.
      opfs.pieceBytes = SECTOR_BYTES;
      const quota = device.startsWith('has no') ? roomForOne(opfs.files(), restored) : Infinity;

      /** Do `work` over a copy of `from`. The tab is closed before change `at`, and does no more after it. */
      const stopAt = async (from: SimulatedOpfs, at: number, work: () => Promise<unknown>) => {
        opfs = from.clone().install();
        const tab = opfs;
        tab.quota = quota;
        let left: SimulatedOpfs | null = null;
        let count = 0;
        tab.failBefore = () => {
          if (!left && count++ === at) left = tab.clone();
          return left !== null;
        };
        await work().catch(() => {});
        return left as SimulatedOpfs | null;
      };
      const restore = async () => {
        await freshBootstrap();
        await (await import('./db-file-store')).writeDatabaseFile(restored);
      };
      const boot = async () => (await freshBootstrap()).bootstrapDatabase();
      const seen = new Map<string, unknown>();
      /** What an undisturbed start shows. Many stops leave the same files. */
      const shownBy = async (left: SimulatedOpfs) => {
        const key = JSON.stringify(digest(left.files()));
        if (!seen.has(key)) {
          opfs = left.clone().install();
          opfs.quota = quota;
          // The page can ask before the start, and would then save this one before it replaces it.
          const { withMemoryDatabase } = await import('./memory-database');
          await freshBootstrap();
          const { bytes } = (await readStoredFile())!;
          const copy = withMemoryDatabase(await initBrowserSqlite(), { bytes, readOnly: true }, (copied) =>
            copied.selectValues(NAMES),
          );
          const { db } = await boot();
          expect(db.selectValue('PRAGMA integrity_check;')).toBe('ok');
          seen.set(key, db.selectValues(NAMES));
          expect(copy).toEqual(seen.get(key));
          expect(await marks()).toEqual([]);
        }
        return seen.get(key);
      };

      const start = opfs;
      const states = new Set<string>();
      const first = new Set<unknown>();
      let stops = 0;
      for (let at = 0; ; at += 1) {
        const left = await stopAt(start, at, restore);
        if (!left) break;
        const shown = await shownBy(left);
        first.add((shown as string[])[0]);
        expect([['saved'], ['restored']], `stop ${at}`).toContainEqual(shown);
        const key = JSON.stringify(digest(left.files()));
        if (states.has(key)) continue;
        states.add(key);
        for (let next = 0; ; next += 1) {
          const again = await stopAt(left, next, boot);
          if (!again) break;
          stops += 1;
          // The second stop never brings back the database that the restore had replaced, or none.
          expect(await shownBy(again), `stop ${at}, then stop ${next}`).toEqual(shown);
        }
      }
      expect(first).toEqual(new Set(['saved', 'restored']));
      expect(stops).toBeGreaterThan(20);
    },
    60_000,
  );

  it.each([
    ['has room for a copy', Infinity],
    ['has no room for a copy', 0],
    ['has no room for a copy, beside the database of an old copy of the app', 0, 'former'],
  ])('says what the next start opens when the device stops working and it %s', async (...row) => {
    const [, room, former] = row;
    await storePool(CURRENT);
    if (former) await storePool(OLD, former as string);
    const restored = await databaseBytes('restored', LARGER_BYTES);
    opfs.pieceBytes = SECTOR_BYTES;
    const start = opfs;
    const quota = (room as number) || roomForOne(start.files(), restored);
    const said = new Set<boolean>();
    for (const failsFrom of ['a write', 'a flush']) {
      for (let at = 0, changes = 1; at < changes; at += 1) {
        opfs = start.clone().install();
        opfs.quota = quota;
        const send = await startWorker();
        let count = 0;
        let isBroken = false;
        const change = (kind: string) => {
          if (kind === failsFrom) isBroken ||= count++ === at;
          return isBroken;
        };
        opfs.failBefore = () => change('a write');
        opfs.failFlush = () => change('a flush');
        const reply = await send({ kind: 'writeDatabaseFile', bytes: restored });
        if (isBroken) changes = at + 2;

        opfs = opfs.clone().install();
        opfs.quota = quota;
        const { db } = await (await freshBootstrap()).bootstrapDatabase();
        expect(db.selectValues(NAMES), `${failsFrom} ${at}`).toEqual([reply.ok ? 'restored' : 'saved']);
        said.add(reply.ok);
      }
    }
    expect(said).toEqual(new Set([true, false]));
  });

  /** The marks in the pool: what a stopped restore leaves, and a finished start does not. */
  const marks = async () =>
    [...(await (await import('../sahpool-files')).readPoolFiles(CURRENT.directory))!.keys()].filter((path) =>
      path.includes('.mark-'),
    );

  /** Do `restore` again and again, each time with the tab closed before the next change. Show each start. */
  async function eachStop(
    quota: number,
    restored: Uint8Array,
    check: (names: unknown[], at: number) => void,
    show = async () => (await (await freshBootstrap()).bootstrapDatabase()).db.selectValues(NAMES),
  ) {
    const start = opfs;
    let stops = 0;
    for (let at = 0; ; at += 1) {
      opfs = start.clone().install();
      const tab = opfs;
      tab.quota = quota;
      let left: SimulatedOpfs | null = null;
      let count = 0;
      tab.failBefore = () => {
        if (!left && count++ === at) left = tab.clone();
        return left !== null;
      };
      await freshBootstrap();
      await (await import('./db-file-store')).writeDatabaseFile(restored).catch(() => {});
      if (!left) return stops;
      stops += 1;
      opfs = (left as SimulatedOpfs).install();
      opfs.quota = quota;
      check(await show(), at);
      expect(await marks()).toEqual([]);
    }
  }

  it('keeps a damaged file that the user chose to restore, on a device with no room for a copy', async () => {
    await storePool(CURRENT);
    const whole = await databaseBytes('restored', LARGER_BYTES);
    const restored = whole.slice(0, whole.length - 3 * 4096);
    opfs.pieceBytes = SECTOR_BYTES;
    const seen = new Set<unknown>();
    const check = (names: unknown[], at: number) => {
      expect([['saved'], ['restored']], `stop ${at}`).toContainEqual(names);
      seen.add(names[0]);
    };
    // SQLite does not open it. What matters is that the start leaves it there, for the user to copy out.
    const stops = await eachStop(roomForOne(opfs.files(), restored), restored, check, async () => {
      const { bootstrapDatabase } = await freshBootstrap();
      await bootstrapDatabase().then(
        ({ db }) => db.close(),
        () => {},
      );
      const { isSameDatabase } = await import('../sqlite-header');
      const { bytes } = (await readStoredFile())!;
      if (isSameDatabase(bytes, restored)) return ['restored'];
      return [(await savedRows(bytes)) === ROWS ? 'saved' : 'neither'];
    });
    expect(seen).toEqual(new Set(['saved', 'restored']));
    expect(stops).toBeGreaterThan(10);
  });

  it('is not misled by the mark of an earlier restore', async () => {
    await storePool(CURRENT);
    await storePool(OLD, 'former');
    await freshBootstrap();
    const { markPoolFile } = await import('../sahpool-files');
    await markPoolFile(CURRENT.directory, CURRENT.database, await databaseBytes('earlier'));
    opfs = opfs.clone().install();
    expect(await marks()).toHaveLength(1);

    const restored = await databaseBytes('restored', LARGER_BYTES);
    opfs.pieceBytes = SECTOR_BYTES;
    const seen = new Set<unknown>();
    await eachStop(roomForOne(opfs.files(), restored), restored, (names, at) => {
      expect([['saved'], ['restored']], `stop ${at}`).toContainEqual(names);
      seen.add(names[0]);
    });
    expect(seen).toEqual(new Set(['saved', 'restored']));
  });

  it.each(['with its name', 'without its name'])(
    'opens the database with the later work, %s, although its mark could not be removed',
    async (name) => {
      const restored = await databaseBytes('restored');
      restored.fill(1, 18, 20);
      let send = await startWorker();
      expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: true });
      opfs = opfs.clone().install();
      const { markPoolFile } = await import('../sahpool-files');
      await markPoolFile(CURRENT.directory, CURRENT.database, restored);
      const [path] = await marks();
      const slot = Object.entries(opfs.files()).find(([, bytes]) =>
        Buffer.from(bytes.subarray(0, 512)).toString('latin1').startsWith(path),
      )![0];
      // The slot can be opened, but no write to it works.
      const refuse = (operation: string) => operation === `write ${slot.split('/').pop()}`;
      opfs.failBefore = refuse;
      send = await startWorker();
      expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'restored' }] });
      expect(await send({ kind: 'execute', sql: UPDATE })).toMatchObject({ ok: true });

      opfs = opfs.clone().install();
      opfs.failBefore = refuse;
      expect(await marks()).toEqual([path]);
      if (name === 'without its name') {
        const database = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
        const bytes = opfs.files()[database];
        bytes.fill(0, 0, 4096);
        opfs.write(database, bytes);
      } else {
        // The restored file as it was, in a slot whose name went and whose data did not.
        const [free] = Object.entries(opfs.files()).find(([, bytes]) => bytes.length === 4096 && !bytes[0])!;
        const left = new Uint8Array(4096 + restored.length);
        left.set(restored, 4096);
        opfs.write(free, left);
        const { locateDatabase } = await import('../db-storage');
        const { file } = await (await locateDatabase())!.read();
        expect(new Uint8Array(await file.arrayBuffer())).not.toEqual(restored);
      }
      send = await startWorker();
      expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'newer' }] });
      // Nor does it stop the same file from being restored again.
      expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: true });
      expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'restored' }] });
    },
  );

  /** Store `bytes` as a restored database that waits for the next start, with no mark, as an earlier build did. */
  async function storeWaiting(bytes: Uint8Array): Promise<void> {
    await freshBootstrap();
    const { addPoolFile } = await import('../sahpool-files');
    await addPoolFile(CURRENT.directory, RESTORED, bytes);
    opfs = opfs.clone().install();
  }
  const RESTORED = `${CURRENT.database}.restored`;
  const isNamed = (bytes: Uint8Array, name: string) =>
    new TextDecoder().decode(bytes.subarray(0, name.length + 1)) === `${name}\0`;
  const slotNamed = (name: string) =>
    Object.entries(opfs.files()).find(([, bytes]) => isNamed(bytes, name))![0];

  it('says what the next start opens when one flush fails and the power then goes', async () => {
    await storePool(CURRENT);
    const restored = await databaseBytes('restored');
    const start = opfs;
    const said = new Set<boolean>();
    for (let at = 0, flushes = 1; at < flushes; at += 1) {
      opfs = start.clone().install();
      const send = await startWorker();
      let count = 0;
      opfs.failFlush = () => count++ === at;
      const reply = await send({ kind: 'writeDatabaseFile', bytes: restored });
      if (count > at) flushes = at + 2;
      opfs = opfs.afterPowerCut().install();
      const { db } = await (await freshBootstrap()).bootstrapDatabase();
      expect(db.selectValues(NAMES), `flush ${at}`).toEqual([reply.ok ? 'restored' : 'saved']);
      said.add(reply.ok);
    }
    expect(said).toEqual(new Set([true, false]));
  });

  it.each(['the next start', 'another restore'])(
    'never gives way to an older one that has its name too, wherever %s is stopped',
    async (work) => {
      await storePool(CURRENT);
      await storeWaiting(await databaseBytes('waiting'));
      const slot = slotNamed(RESTORED);
      const waiting = opfs.files()[slot];
      const older = new Uint8Array(waiting.length);
      older.set(waiting.subarray(0, 4096));
      older.set((await databaseBytes('older')).subarray(0, waiting.length - 4096), 4096);
      // Listed last, so the one that is to win is removed first when both go.
      opfs.write(`${CURRENT.directory}/.opaque/listed-last`, older);
      opfs.touch(slot);

      const seen = new Set<unknown>();
      const start = opfs;
      const restored = await databaseBytes('restored');
      if (work === 'another restore') {
        await eachStop(Infinity, restored, (names, at) => {
          expect([['waiting'], ['restored']], `stop ${at}`).toContainEqual(names);
          seen.add(names[0]);
        });
        opfs = start.clone().install();
        const send = await startWorker();
        expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: true });
        expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'restored' }] });
        expect(seen).toEqual(new Set(['waiting', 'restored']));
        return;
      }
      for (let at = 0, changes = 1; at < changes; at += 1) {
        opfs = start.clone().install();
        const tab = opfs;
        let left: SimulatedOpfs | null = null;
        let count = 0;
        tab.failBefore = () => {
          if (!left && count++ === at) left = tab.clone();
          return left !== null;
        };
        await freshBootstrap()
          .then(({ bootstrapDatabase }) => bootstrapDatabase())
          .catch(() => {});
        if (left) changes = at + 2;
        opfs = ((left as SimulatedOpfs | null) ?? tab.clone()).install();
        const { db } = await (await freshBootstrap()).bootstrapDatabase();
        expect(db.selectValues(NAMES), `stop ${at}`).toEqual(['waiting']);
        seen.add(at);
      }
      expect(seen.size).toBeGreaterThan(5);
    },
  );

  // Two tabs that were opened all the same, where the browser gives no lock.
  it.each(['another start', 'a start'])(
    'that waits, or is made, is not lost to %s at any moment',
    async (second) => {
      await storePool(CURRENT);
      const restored = await databaseBytes('restored');
      if (second === 'another start') await storeWaiting(restored);
      const start = opfs;
      hurry();
      for (let offset = 0; offset < 100; offset += 1) {
        opfs = start.clone().install({ locks: undefined });
        const other = await freshModule();
        const first = await freshModule();
        const { writeDatabaseFile } = await import('./db-file-store');
        // Else the two would not be at work at the same time.
        await Promise.all([first.loadSqlite3(), other.loadSqlite3()]);
        const work =
          second === 'another start' ? first.bootstrapDatabase('current') : writeDatabaseFile(restored);
        for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
        // The one that comes second cannot open a pool that the first has open.
        await Promise.allSettled([work, other.bootstrapDatabase('current')]);

        opfs = opfs.clone().install();
        const { db } = await (await freshBootstrap()).bootstrapDatabase();
        expect(db.selectValues(NAMES), `offset ${offset}`).toEqual(['restored']);
      }
    },
  );

  it('is not removed when another tab gave it the final name, and the copy here then fails', async () => {
    await storePool(CURRENT);
    const header = opfs.files()[slotNamed(CURRENT.database)].slice(0, 4096);
    await storeWaiting(await databaseBytes('restored'));
    const waiting = slotNamed(RESTORED);
    let isFinished = false;
    opfs.failBefore = () => {
      const files = Object.values(opfs.files());
      if (isFinished || files.some((bytes) => isNamed(bytes, CURRENT.database))) return false;
      isFinished = true;
      opfs.write(waiting, new Uint8Array([...header, ...opfs.files()[waiting].subarray(4096)]));
      return true;
    };
    await expect((await freshBootstrap()).bootstrapDatabase()).rejects.toThrow();
    expect(isFinished).toBe(true);
    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db, 'restored');
  });

  it('stops the start while its first name cannot be removed, so that it never replaces later work', async () => {
    await storePool(CURRENT);
    await storeWaiting(await databaseBytes('restored'));
    const slot = slotNamed(RESTORED).split('/').pop();
    opfs.failBefore = (operation) => operation === `write ${slot}`;
    const { bootstrapDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });

    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db, 'restored');
  });

  it('has its first name back when the final one could not be given, beside a former database', async () => {
    await storePool(CURRENT);
    await storePool(OLD, 'former');
    await storeWaiting(await databaseBytes('restored', LARGER_BYTES));
    const slot = slotNamed(RESTORED).split('/').pop();
    // There is no room for a copy, so the file itself gets the name, and the second part of that write fails once.
    opfs.quota = sizeOf(opfs.files()) + 20_000;
    opfs.pieceBytes = SECTOR_BYTES;
    let writes = 0;
    opfs.failBefore = (operation) => operation === `write ${slot}` && ++writes === 2;
    const { bootstrapDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'DATABASE_UNREACHABLE' });

    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db, 'restored');
  });

  it.each([
    ['first', RESTORED, false],
    ['final', CURRENT.database, true],
  ])('is not taken for stored when the device changed its %s name', async (_, name, isRestored) => {
    await storePool(CURRENT);
    const send = await startWorker();
    const bytes = await databaseBytes('restored');
    // The name of the present database is not written again, so this is that of the restored one.
    let isChanged = false;
    opfs.failFlush = (_name, stored) => {
      if (isChanged || !isNamed(stored, name)) return false;
      isChanged = true;
      stored[1] ^= 1;
      return false;
    };
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: isRestored });
    expect(isChanged).toBe(true);
    opfs = opfs.clone().install();
    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expectSaved(db, isRestored ? 'restored' : 'saved');
  });

  it.each([
    // Without its mark, a restore on a full device can end with the database of an old copy of the app.
    ['and takes the next write', 1],
    ['and each later write', Infinity],
  ])('changes nothing when the device refuses the mark %s, and says that it failed', async (_, failures) => {
    await storePool(CURRENT);
    const before = digest();
    const send = await startWorker();
    let writes = 0;
    opfs.failBefore = () => ++writes <= failures;
    const bytes = await databaseBytes('restored');
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: false });
    expect(digest()).toEqual(before);
  });

  it('does not say that a database is restored when the device lost it', async () => {
    await storePool(CURRENT);
    const restored = await databaseBytes('restored', LARGER_BYTES);
    opfs.pieceBytes = SECTOR_BYTES;
    opfs.quota = roomForOne(opfs.files(), restored);
    const send = await startWorker();
    const named = `${CURRENT.database}\0`;
    // The new name reaches the device, but the data behind it does not survive.
    opfs.failFlush = (_, bytes) => {
      if (new TextDecoder().decode(bytes.subarray(0, named.length)) !== named) return false;
      bytes.fill(0);
      opfs.failBefore = () => true;
      return true;
    };
    // The code is what gives the user a sentence of their own: keep the file, and restore it again.
    expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({
      ok: false,
      error: { code: 'RESTORE_LOST' },
    });
  });

  it('leaves the pool without a database that was cut off, when there is no whole one', async () => {
    await storePool(CURRENT);
    const slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const bytes = opfs.files()[slot];
    bytes.fill(0, 0, 4096);
    opfs.write(slot, bytes.subarray(0, bytes.length - 8192));
    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expect(db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
  });

  it.each(['first', 'last'])(
    'gives the name back to the file written last, listed %s, when two whole ones have none',
    async (place) => {
      // A replaced database can lose its name too, when the write that gives it up is cut off.
      await storePool(CURRENT, 'replaced');
      let slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
      const replaced = opfs.files()[slot];
      await storePool(CURRENT);
      const last = opfs.files()[slot];
      for (const bytes of [replaced, last]) bytes.fill(0, 0, 4096);
      const added = `${CURRENT.directory}/.opaque/listed-last`;
      opfs.write(slot, place === 'first' ? last : replaced);
      opfs.write(added, place === 'first' ? replaced : last);
      if (place === 'last') slot = added;
      opfs.touch(slot);
      expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
    },
  );

  it('opens the restored database when its copy got its name, and the device then failed twice', async () => {
    await storePool(CURRENT);
    await freshBootstrap();
    const { addPoolFile } = await import('../sahpool-files');
    await addPoolFile(CURRENT.directory, `${CURRENT.database}.restored`, await databaseBytes('restored'));
    opfs = opfs.clone().install();
    let left = 2;
    const named = `${CURRENT.database}\0`;
    opfs.failFlush = (_, bytes) => {
      const isNamed = new TextDecoder().decode(bytes.subarray(0, named.length)) === named;
      if (!isNamed || left < 2) return false;
      left = 1;
      return true;
    };
    // The next write is the one that takes the name away again.
    opfs.failBefore = () => left === 1 && left-- === 1;
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db, 'restored');
    expect(left).toBe(0);
  });

  it('stores all of a file before its name, and refuses a file that the device changed', async () => {
    await storePool(CURRENT);
    const restored = await databaseBytes('restored');
    const start = opfs;

    // What a slot has that is not flushed yet can reach the device in any order, or never.
    opfs = start.clone().install();
    let send = await startWorker();
    const waiting = new Map<string, number>();
    let length = 0;
    opfs.pieceBytes = (bytes) => {
      length = bytes;
      return Infinity;
    };
    const faults: string[] = [];
    opfs.failBefore = (operation) => {
      const name = operation.replace('write ', '');
      for (const [other, bytes] of waiting) {
        // Only the header that empties a slot may still wait, and only for the data of the same slot.
        if (other !== name || bytes > 4096) faults.push(`${operation}, before ${bytes} bytes of ${other}`);
      }
      waiting.set(name, Math.max(length, waiting.get(name) ?? 0));
      return false;
    };
    opfs.failFlush = (name) => {
      waiting.delete(name);
      return false;
    };
    expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: true });
    expect(faults).toEqual([]);
    // A first name that comes back after a power cut would put the restored database over later work.
    expect([...waiting.keys()]).toEqual([]);

    opfs = start.clone().install();
    send = await startWorker();
    opfs.failFlush = (_, bytes) => {
      if (bytes.length > 4096 + 100) bytes[4096 + 100] ^= 1;
      return false;
    };
    expect(await send({ kind: 'writeDatabaseFile', bytes: restored })).toMatchObject({ ok: false });
    opfs = opfs.clone().install();
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it('takes a former database, and not an earlier copy of it that never got its name', async () => {
    await storePool(CURRENT, 'earlier');
    const slot = `${CURRENT.directory}/.opaque/${databaseSlot()}`;
    const bytes = opfs.files()[slot];
    // Nor when there is a mark for a file of the same size that is not this one.
    const { markPoolFile } = await import('../sahpool-files');
    const other = bytes.slice(4096);
    other[other.length - 1] ^= 1;
    await markPoolFile(CURRENT.directory, CURRENT.database, other);
    bytes.fill(0, 0, 4096);
    opfs.write(slot, bytes);
    await storePool(OLD);
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);
  });

  it.each([
    ['empty', new Uint8Array()],
    ['not a database', new Uint8Array(4096).fill(7)],
  ])('never gives up the database for a restored file that is %s', async (_, bytes) => {
    await storePool(CURRENT);
    await freshBootstrap();
    const { addPoolFile } = await import('../sahpool-files');
    await addPoolFile(CURRENT.directory, `${CURRENT.database}.restored`, bytes);
    expect(await savedRows((await readStoredFile())!.bytes)).toBe(ROWS);
    expectSaved((await (await freshBootstrap()).bootstrapDatabase()).db);

    // And nothing of it is left to take the place of the database later.
    opfs = opfs.clone().install();
    const { readPoolFiles } = await import('../sahpool-files');
    expect([...(await readPoolFiles(CURRENT.directory))!.keys()]).toEqual([CURRENT.database]);
  });

  /** Leave the pool with its database and this many free slots, as a full device did when it made the pool. */
  function leaveFreeSlots(count: number): void {
    const free = Object.entries(opfs.files())
      .filter(([path, bytes]) => path.startsWith(CURRENT.directory) && bytes[0] === 0)
      .map(([path]) => path);
    for (const path of free.slice(count)) opfs.remove(path);
  }
  const UPDATE = "UPDATE items SET name = 'newer-' || id;";

  it('gives a pool that is short of slots the slot that the journal of the new database needs', async () => {
    await storePool(CURRENT);
    leaveFreeSlots(0);
    const send = await startWorker();
    const bytes = await databaseBytes('restored');
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: true });
    expect(await send({ kind: 'execute', sql: UPDATE })).toMatchObject({ ok: true });
  });

  it('changes nothing in a pool that is short of slots when the device has no room for more', async () => {
    await storePool(CURRENT);
    leaveFreeSlots(1);
    opfs.quota = Object.values(opfs.files()).reduce((total, each) => total + each.byteLength, 0);
    const [database, before] = [databaseSlot(), digest()];
    // Only the present one can be written to, so a restore that gives it up first would succeed.
    opfs.failBefore = (operation) => operation.startsWith('write') && operation !== `write ${database}`;
    const send = await startWorker();
    const bytes = await databaseBytes('restored');
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: false });
    expect(digest()).toEqual(before);
  });

  it('opens a restored database that was made for a write-ahead log, which the pool cannot keep', async () => {
    await storePool(CURRENT);
    const bytes = await databaseBytes('restored');
    bytes.fill(2, 18, 20);
    const send = await startWorker();
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: true });
    expect(await send({ kind: 'query', sql: NAMES })).toMatchObject({ result: [{ name: 'restored' }] });
  });

  it('works on a device that has no database yet', async () => {
    const send = await startWorker();
    const bytes = await databaseBytes('restored');
    expect(await send({ kind: 'writeDatabaseFile', bytes })).toMatchObject({ ok: true });
    opfs = opfs.clone().install();
    const { db } = await (await freshBootstrap()).bootstrapDatabase();
    expectSaved(db, 'restored');
    db.exec("UPDATE items SET name = 'x' || name;"); // The pool still has room for a journal.
  });
});
