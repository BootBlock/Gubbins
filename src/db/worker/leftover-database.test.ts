// @vitest-environment node
/**
 * A database that an old copy of the app keeps beside this build's own, over a simulated OPFS and with the
 * real sqlite-wasm module. The old one is the user's only copy of what is in it, and the new one is the only
 * copy of everything else.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@sqlite.org/sqlite-wasm';
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { initBrowserSqlite } from '../../test/browser-sqlite';
import { BASELINE_REVISION, migrations, runMigrations } from '../migrations';
import type { SqlParams, SqlRow } from '../rpc/driver';
import { createLocalDriver } from './local-driver';

vi.mock('@sqlite.org/sqlite-wasm', () => ({ default: () => initBrowserSqlite() }));

const FORMER = 'gubbins.sqlite3';
const CURRENT = 'itemgubbins.sqlite3';
const FORMER_POOL = '.gubbins-sahpool';

/** A database as the app makes it at its first start, and then what `add` puts in it. */
async function databaseWith(...add: string[]): Promise<Uint8Array> {
  const sqlite3 = await initBrowserSqlite();
  const db: Database = new sqlite3.oo1.DB(':memory:', 'c');
  const execute = (sql: string, params?: SqlParams) => {
    db.exec(sql, { bind: params });
    return { rowsModified: 0, lastInsertRowId: null };
  };
  await runMigrations(
    createLocalDriver({
      query: (sql, params) => db.selectObjects(sql, params) as SqlRow[],
      execute,
      transaction: (statements) => statements.forEach(({ sql, params }) => execute(sql, params)),
    }),
    migrations,
  );
  for (const sql of add) db.exec(sql);
  const bytes = sqlite3.capi.sqlite3_js_db_export(db.pointer!).slice();
  db.close();
  return bytes;
}

const LOCATION = "INSERT INTO locations (id, name) VALUES ('shed', 'Shed');";

let unused: Uint8Array;
let used: Uint8Array;
let opfs: SimulatedOpfs;

beforeEach(async () => {
  unused ??= await databaseWith();
  used ??= await databaseWith(LOCATION);
  vi.resetModules();
  opfs = new SimulatedOpfs().install();
  vi.stubGlobal('location', new URL('http://localhost/'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const load = () => import('./leftover-database');

/** What the page knows at its first start. */
const NOTHING = { ignored: [], withContent: [] };

/** Store a database in the pool of the old app, as that app did. */
async function storeInFormerPool(bytes: Uint8Array): Promise<void> {
  const sqlite3 = await initBrowserSqlite();
  const pool = await sqlite3.installOpfsSAHPoolVfs({ directory: FORMER_POOL, initialCapacity: 8 });
  await pool.importDb(`/${FORMER}`, bytes);
  opfs = opfs.clone().install();
}

describe('findLeftoverDatabases', () => {
  it('finds nothing when the old app has no database', async () => {
    opfs.write(CURRENT, used);
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toEqual([]);
  });

  it('finds a database with content in each store', async () => {
    await storeInFormerPool(used);
    opfs.write(CURRENT, unused);
    opfs.write(FORMER, used);
    const found = await (await load()).findLeftoverDatabases(NOTHING);
    expect(found).toMatchObject([
      { store: 'opfs', hasContent: true },
      { store: 'sahpool', hasContent: true },
    ]);
  });

  it('says that nobody used a database which has only what every new one has', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, unused);
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ hasContent: false }]);
  });

  it('counts one row in any table, also where a new database has no rows', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, await databaseWith("INSERT INTO tags (id, name) VALUES ('t', 'Tools');"));
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ hasContent: true }]);
  });

  it('does not count the settings that devices share as content', async () => {
    opfs.write(CURRENT, used);
    opfs.write(
      FORMER,
      await databaseWith("INSERT INTO settings (id, store_key, field, value) VALUES ('a', 'b', 'c', '1');"),
    );
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ hasContent: false }]);
  });

  it('counts a database that it cannot read, so that the user is told', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, 'not a database, but it was stored as one');
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ hasContent: true }]);
  });

  it('counts a database of something else, so that the user is told', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, await databaseWith('PRAGMA foreign_keys = OFF; DROP TABLE items;'));
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ hasContent: true }]);
  });

  it('does not read a database again to know that it has content', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, used);
    const { findLeftoverDatabases } = await load();
    const [{ fingerprint }] = (await findLeftoverDatabases(NOTHING)) as [{ fingerprint: string }];
    const memory = await import('./memory-database');
    const read = vi.spyOn(memory, 'withMemoryDatabase');
    expect(await findLeftoverDatabases({ ignored: [], withContent: [fingerprint] })).toMatchObject([
      { hasContent: true },
    ]);
    expect(read).not.toHaveBeenCalled();
  });

  it.each([
    ['there is no other', {}],
    ['the current file is empty', { [CURRENT]: '' }],
  ])('says nothing about the database that is still to be adopted: %s', async (_, others) => {
    for (const [name, content] of Object.entries(others)) opfs.write(name, content);
    opfs.write(FORMER, used);
    const { findLeftoverDatabases, copyLeftoverDatabase, deleteLeftoverDatabase } = await load();
    expect(await findLeftoverDatabases(NOTHING)).toEqual([]);
    await expect(copyLeftoverDatabase('opfs')).rejects.toThrow(/in use/);
    await expect(deleteLeftoverDatabase('opfs', 'any')).rejects.toThrow(/in use/);
    expect(opfs.has(FORMER)).toBe(true);
  });

  it('leaves out one that is ignored, until it changes', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, used);
    const { findLeftoverDatabases } = await load();
    const [{ fingerprint }] = (await findLeftoverDatabases(NOTHING)) as [{ fingerprint: string }];
    expect(await findLeftoverDatabases({ ...NOTHING, ignored: [fingerprint] })).toEqual([]);

    // The same size, and one more transaction.
    const changed = used.slice();
    changed[27]! += 1;
    opfs.write(FORMER, changed);
    expect(await findLeftoverDatabases({ ...NOTHING, ignored: [fingerprint] })).toHaveLength(1);
  });

  it('still finds one store when the other cannot be read', async () => {
    await storeInFormerPool(used);
    opfs.write(CURRENT, used);
    opfs.write(FORMER, used);
    opfs.unreadable.add(FORMER);
    expect(await (await load()).findLeftoverDatabases(NOTHING)).toMatchObject([{ store: 'sahpool' }]);
  });
});

describe('copyLeftoverDatabase', () => {
  it.each(['opfs', 'sahpool'] as const)('reads all of it and changes nothing (%s)', async (store) => {
    if (store === 'opfs') opfs.write(FORMER, used);
    else await storeInFormerPool(used);
    opfs.write(CURRENT, unused);
    const before = opfs.files();

    const copy = await (await load()).copyLeftoverDatabase(store);

    expect(copy).toMatchObject({ complete: true, baselineRevision: BASELINE_REVISION });
    expect(copy!.snapshot!.tables.locations).toMatchObject([{ id: 'shed', name: 'Shed' }]);
    expect(Buffer.compare(copy!.bytes, used)).toBe(0);
    expect(opfs.files()).toEqual(before);
  });

  it.each([
    // Any table of this build that an older one did not have.
    ['no table of a later build', true, 'DROP TABLE item_attachments;'],
    ['a table that it cannot read', false, 'DROP TABLE tags; CREATE TABLE tags (other TEXT);'],
    [
      'a row whose parent is missing',
      false,
      "PRAGMA foreign_keys = OFF; INSERT INTO item_aliases (id, item_id, alias) VALUES ('a', 'gone', 'x');",
    ],
  ])('says whether all of it was read when it has %s', async (_, complete, change) => {
    opfs.write(CURRENT, unused);
    opfs.write(FORMER, await databaseWith(LOCATION, change));
    const copy = await (await load()).copyLeftoverDatabase('opfs');
    expect(copy).toMatchObject({ complete });
    expect(copy!.snapshot!.tables.locations).toHaveLength(1);
  });

  it('says so when SQLite reads past damage', async () => {
    opfs.write(CURRENT, unused);
    const damaged = await databaseWith(
      "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO tags (id, name) SELECT 't' || i, 'tag ' || i FROM n;",
      "PRAGMA writable_schema = ON; UPDATE sqlite_schema SET rootpage = (SELECT rootpage FROM sqlite_schema WHERE name = 'contacts') WHERE name = 'wishlist'; PRAGMA writable_schema = OFF;",
    );
    opfs.write(FORMER, damaged);
    expect(await (await load()).copyLeftoverDatabase('opfs')).toMatchObject({ complete: false });
  });

  it.each([
    ['is no database', async () => new TextEncoder().encode('not a database')],
    ['has no items', () => databaseWith(LOCATION, 'PRAGMA foreign_keys = OFF; DROP TABLE items;')],
  ])('gives the stored files of one that %s', async (_, content) => {
    const bytes = await content();
    opfs.write(CURRENT, unused);
    opfs.write(FORMER, bytes);
    const copy = await (await load()).copyLeftoverDatabase('opfs');
    expect(copy).toMatchObject({ complete: false, snapshot: null, journal: null });
    expect(Buffer.compare(copy!.bytes, bytes)).toBe(0);
  });

  it('says so when a journal beside it cannot be applied', async () => {
    opfs.write(CURRENT, unused);
    opfs.write(FORMER, used);
    opfs.write(`${FORMER}-journal`, 'x'.repeat(2000));
    const memory = await import('./memory-database');
    vi.spyOn(memory, 'applyJournal').mockImplementation(() => {
      throw new Error('refused');
    });
    expect(await (await load()).copyLeftoverDatabase('opfs')).toMatchObject({ complete: false });
  });

  it('has nothing to give when it is gone', async () => {
    opfs.write(CURRENT, used);
    expect(await (await load()).copyLeftoverDatabase('opfs')).toBeNull();
  });
});

describe('deleteLeftoverDatabase', () => {
  /** Everything a user of both apps can have, beside the database to delete. */
  const others = {
    [CURRENT]: 'ours',
    [`${CURRENT}-journal`]: 'our journal',
    [`${CURRENT}.restored`]: '',
    'itemgubbins-images/a.webp': 'our photo',
    'images/b.webp': 'a photo',
  };

  it('deletes the plain one and its journal, and nothing else', async () => {
    for (const [name, content] of Object.entries(others)) opfs.write(name, content);
    await storeInFormerPool(used);
    const before = opfs.files();
    opfs.write(FORMER, used);
    opfs.write(`${FORMER}-journal`, '');
    const { copyLeftoverDatabase, deleteLeftoverDatabase } = await load();
    const { digest } = (await copyLeftoverDatabase('opfs'))!;
    expect(await deleteLeftoverDatabase('opfs', digest)).toBe('deleted');
    expect(opfs.files()).toEqual(before);
  });

  it('deletes the one in the pool, and nothing else', async () => {
    for (const [name, content] of Object.entries(others)) opfs.write(name, content);
    opfs.write('.itemgubbins-sahpool/.opaque/slot', 'a slot of this build');
    const before = opfs.files();
    await storeInFormerPool(used);
    const { copyLeftoverDatabase, deleteLeftoverDatabase } = await load();
    const { digest } = (await copyLeftoverDatabase('sahpool'))!;
    expect(await deleteLeftoverDatabase('sahpool', digest)).toBe('deleted');
    expect(opfs.files()).toEqual(before);
  });

  it.each([
    ['the database', FORMER, () => used.slice().fill(7, 5000, 5001)],
    ['only its journal', `${FORMER}-journal`, () => new Uint8Array([1])],
  ])('leaves it when %s changed after the copy', async (_, name, content) => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, used);
    const { copyLeftoverDatabase, deleteLeftoverDatabase } = await load();
    const { digest } = (await copyLeftoverDatabase('opfs'))!;
    opfs.write(name, content());
    const before = opfs.files();
    expect(await deleteLeftoverDatabase('opfs', digest)).toBe('changed');
    expect(opfs.files()).toEqual(before);
  });

  it.each([
    ['opfs', () => opfs.unopenable.add(FORMER)],
    ['sahpool', () => (opfs.failBefore = (operation) => operation.startsWith('remove '))],
  ] as const)('reports one that the old app has open, and leaves all of it (%s)', async (store, hold) => {
    opfs.write(CURRENT, used);
    if (store === 'sahpool') await storeInFormerPool(used);
    else {
      opfs.write(FORMER, used);
      opfs.write(`${FORMER}-journal`, '');
    }
    const { copyLeftoverDatabase, deleteLeftoverDatabase } = await load();
    const { digest } = (await copyLeftoverDatabase(store))!;
    const before = opfs.files();
    hold();
    await expect(deleteLeftoverDatabase(store, digest)).rejects.toThrow();
    expect(opfs.files()).toEqual(before);
  });

  it('has deleted it when only the empty file stays', async () => {
    opfs.write(CURRENT, used);
    opfs.write(FORMER, used);
    const { copyLeftoverDatabase, deleteLeftoverDatabase, findLeftoverDatabases } = await load();
    const { digest } = (await copyLeftoverDatabase('opfs'))!;
    opfs.failBefore = (operation) => operation === `remove ${FORMER}`;
    expect(await deleteLeftoverDatabase('opfs', digest)).toBe('deleted');
    expect(await findLeftoverDatabases(NOTHING)).toEqual([]);
  });
});
