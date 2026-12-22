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

vi.mock('@sqlite.org/sqlite-wasm', () => ({ default: () => initBrowserSqlite() }));

const OLD = { directory: '.gubbins-sahpool', database: '/gubbins.sqlite3' };
const CURRENT = { directory: '.itemgubbins-sahpool', database: '/itemgubbins.sqlite3' };
const ROWS = 400;

let opfs: SimulatedOpfs;

beforeEach(() => {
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

/** The slot file that holds a database, which is not always the largest: a journal can be larger. */
const databaseSlot = () =>
  Object.entries(opfs.files())
    .find(([, bytes]) => new TextDecoder().decode(bytes.subarray(4096, 4096 + 15)) === 'SQLite format 3')![0]
    .split('/')
    .pop()!;

describe('a fallback database from before the rename', () => {
  it('is copied into the current pool, and the old pool is then removed', async () => {
    await storePool(OLD);
    const boot = await (await freshBootstrap()).bootstrapDatabase();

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
    // Damage a page that the journal does not restore, so what it gives is not a sound database.
    const slot = `${OLD.directory}/.opaque/${databaseSlot()}`;
    const bytes = opfs.files()[slot];
    bytes.fill(0xff, 4096 + 100, 4096 + 4096);
    bytes.fill(0xff, bytes.length - 40_960);
    opfs.write(slot, bytes);
    const before = digest();

    const { bootstrapDatabase, readLegacyPoolDatabase } = await freshBootstrap();
    await expect(bootstrapDatabase()).rejects.toMatchObject({ code: 'OPFS_UNAVAILABLE' });

    expect(digest()).toMatchObject(before);
    expect(Buffer.compare((await readLegacyPoolDatabase())!, bytes.subarray(4096))).toBe(0);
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

  it('does not block the start when it is the empty file of an unfinished first run', async () => {
    new (await openPool(OLD)).OpfsSAHPoolDb(OLD.database);
    opfs = opfs.clone().install();

    const boot = await (await freshBootstrap()).bootstrapDatabase();
    expect(boot.db.selectValue('SELECT count(*) FROM sqlite_schema;')).toBe(0);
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

    expect(await verifySqliteBinary((await readDatabaseFile())!)).toMatchObject({ ok: true });
  });

  it.each([
    ['a plain file', () => opfs.write('gubbins.sqlite3', 'SQLite format 3')],
    ['a pool', () => storePool(OLD, 'typed later')],
  ])('wins over a new database that an old copy of the app made later, in %s', async (_, makeOld) => {
    await storePool(CURRENT);
    await makeOld();
    const old = Object.entries(digest()).filter(([path]) => !path.startsWith(CURRENT.directory));

    const boot = await (await freshBootstrap()).bootstrapDatabase();

    expect(boot.vfs).toBe('opfs-sahpool');
    expectSaved(boot.db);
    // And whatever the user typed there is kept.
    expect(digest()).toMatchObject(Object.fromEntries(old));
  });
});
