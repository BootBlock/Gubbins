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
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { initBrowserSqlite } from '../../test/browser-sqlite';

/** Set to give the code under test a browser that offers the primary OPFS VFS as well. */
let openPrimary: (() => never) | null = null;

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

/** How many rows of a copied-out database are the saved ones, or a fault when it cannot be read. */
async function savedRows(bytes: Uint8Array): Promise<unknown> {
  const { withMemoryDatabase } = await import('./memory-database');
  return withMemoryDatabase(await initBrowserSqlite(), { bytes, readOnly: true }, (db) =>
    db.selectValue("SELECT count(*) FROM items WHERE name LIKE 'saved-%';"),
  );
}

/** A fresh copy of the code under test, as a new worker would load it. */
async function freshBootstrap() {
  vi.resetModules();
  return await import('./sqlite-bootstrap');
}

function expectSaved(db: Database, value = 'saved'): void {
  expect(db.selectValue('PRAGMA integrity_check;')).toBe('ok');
  expect(db.selectValue('SELECT count(*) FROM items;')).toBe(ROWS);
  expect(db.selectValue('SELECT count(*) FROM items WHERE name LIKE ?;', [`${value}-%`])).toBe(ROWS);
}

/** What is on disk, short enough to compare and to print. */
const digest = (files = opfs.files()): Record<string, string> =>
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
      code: 'OPFS_UNAVAILABLE',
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

    const { bootstrapDatabase, checkLegacyAdoption, readLegacyPoolDatabase } = await freshBootstrap();
    await expect(checkLegacyAdoption()).rejects.toThrow('file is not a database');
    await expect(bootstrapDatabase()).rejects.toThrow('file is not a database');

    expect(digest()).toMatchObject(before);
    const copy = (await readLegacyPoolDatabase())!;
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
      code: 'OPFS_UNAVAILABLE',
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

describe('the current fallback database', () => {
  it('is not deleted when one of its files cannot be opened, and opens on the next try', async () => {
    await storePool(CURRENT);
    const before = digest();
    opfs.unopenable.add(databaseSlot());

    const { bootstrapDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'OPFS_UNAVAILABLE' });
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
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'OPFS_UNAVAILABLE' });

    opfs.unopenable.clear();
    const { readDatabaseFile } = await import('./db-file-store');
    expect(await savedRows((await readDatabaseFile())!.bytes)).toBe(ROWS);
    expectSaved((await bootstrapDatabase()).db);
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
        const { readPoolFiles } = await import('../sahpool-files');
        const files = (await readPoolFiles(CURRENT.directory))!;
        opfs = new SimulatedOpfs().install();
        for (const [path, file] of files) {
          opfs.write(path.slice(1), new Uint8Array(await file.arrayBuffer()));
        }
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
