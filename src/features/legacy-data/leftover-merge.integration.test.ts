// @vitest-environment node
/**
 * What becomes of an inventory when the user does what the notice says: save a copy of the old database, and
 * restore that file with Merge. It goes through the real file and the real restore, over real databases.
 */
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { zipSync, strToU8 } from 'fflate';
import { migrations } from '@/db/migrations';
import { runMigrations } from '@/db/migrations/engine';
import { UNASSIGNED_LOCATION_ID } from '@/db/repositories/constants';
import { ItemRepository, LocationRepository } from '@/db/repositories';
import { readDbPresence, writeDbPresence } from '@/db/db-presence';
import { readBackupFile } from '@/features/backup/backup-format';
import { restoreBackup } from '@/features/backup/restore-backup';
import { buildLocalSnapshot, restoreSnapshot } from '@/features/sync/snapshot';
import { BUILTIN_ROLE_IDS } from '@/features/users/builtin-roles';
import { createMemoryDriver, type MemoryDriver } from '@/test/drivers/memory-driver';
import { saveLeftover } from './leftover-database';

const db = vi.hoisted(() => ({ driver: null as unknown }));
vi.mock('@/db/client', () => ({
  getDatabaseDriver: () => db.driver,
  listStoredPhotoPaths: async () => ['images/kept.webp'],
}));
vi.mock('@/features/export/zip-in-worker', () => ({
  zipInVaultWorker: async (files: Record<string, string>, assets: Record<string, Uint8Array>) =>
    zipSync({
      ...Object.fromEntries(Object.entries(files).map(([path, text]) => [path, strToU8(text)])),
      ...assets,
    }),
}));
const writeImageFiles = vi.hoisted(() => vi.fn(async () => ({ failed: [] })));
vi.mock('@/features/images/opfs-images', () => ({ writeImageFiles, readAllImages: vi.fn() }));
const named = (name: string) => ({ name, bytes: new Uint8Array([1]) });
vi.mock('@/features/images/leftover-photos', () => ({
  readLeftoverPhotos: async () => ({
    photos: [named('kept.webp'), named('deleted.webp')],
    complete: true,
    missing: 0,
  }),
  deleteLeftoverPhotos: vi.fn(),
}));

let here: MemoryDriver;
let old: MemoryDriver;

async function newDatabase(): Promise<MemoryDriver> {
  const driver = createMemoryDriver();
  await runMigrations(driver, migrations);
  await driver.execute('PRAGMA foreign_keys = ON;');
  return driver;
}

/** Say when a row was last changed. Two changes in one test can have the same clock time. */
const stamp = (driver: MemoryDriver, table: string, id: string, at: number) =>
  driver.execute(`UPDATE ${table} SET updated_at = ? WHERE id = ?;`, [at, id]);

const valuesOf = async (driver: MemoryDriver, sql: string) =>
  (await driver.query<{ v: unknown }>(sql)).map(({ v }) => v);

/** Make a copy of the old database as the notice does, and return the file. */
async function saveCopy(): Promise<Uint8Array> {
  let file: Blob | undefined;
  db.driver = {
    copyLeftoverDatabase: async () => ({
      bytes: strToU8('SQLite format 3\0the old one'),
      journal: null,
      snapshot: await buildLocalSnapshot(old),
      baselineRevision: 'x',
      complete: true,
      digest: 'd',
    }),
  };
  await saveLeftover(
    { store: 'opfs', fingerprint: 'f', hasContent: true },
    {
      filename: 'old.zip',
      save: async (blob) => {
        file = blob;
        return 'saved';
      },
    },
  );
  db.driver = here;
  return new Uint8Array(await file!.arrayBuffer());
}

const mergeOld = async () => restoreBackup(readBackupFile(await saveCopy()), 'merge');

/** Both apps start from the same data, as they do after a backup is restored in the old one. */
async function shareWithOld(): Promise<void> {
  await restoreSnapshot(old, await buildLocalSnapshot(here));
}

const PAST = 1_000_000;
const LATER = 2_000_000;

beforeEach(async () => {
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
  });
  writeImageFiles.mockClear();
  [here, old] = await Promise.all([newDatabase(), newDatabase()]);
  db.driver = here;
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all([here.close(), old.close()]);
});

it('adds what only the old database has', async () => {
  await new ItemRepository(here).create({ name: 'Hammer', quantity: 1 });
  await new ItemRepository(old).create({ name: 'Saw', quantity: 4 });
  await mergeOld();
  expect(await valuesOf(here, "SELECT name || ' ' || quantity AS v FROM items ORDER BY name;")).toEqual([
    'Hammer 1',
    'Saw 4',
  ]);
});

it('keeps the built-in roles as the user changed them here', async () => {
  const [role] = [...BUILTIN_ROLE_IDS];
  await here.execute(
    "UPDATE roles SET permissions = '[\"items:read\"]', description = 'Mine' WHERE id = ?;",
    [role!],
  );
  await stamp(here, 'roles', role!, PAST);
  // A new database gives them the time of its first start, which is later.
  await old.execute("INSERT INTO roles (id, name, permissions) VALUES ('own', 'Night shift', '[]');");
  await old.execute(
    "INSERT INTO users (id, username, display_name, role_id) VALUES ('u', 'ann', 'Ann', ?), ('w', 'bo', 'Bo', 'own');",
    [role!],
  );
  await mergeOld();
  expect(
    await valuesOf(here, `SELECT permissions || description AS v FROM roles WHERE id = '${role}';`),
  ).toEqual(['["items:read"]Mine']);
  // The roles that the user made come with their users.
  expect(await valuesOf(here, "SELECT role_id AS v FROM users WHERE kind = 'normal' ORDER BY id;")).toEqual([
    role,
    'own',
  ]);
});

it.each([
  ['here', LATER, PAST, 'here'],
  ['in the old database', PAST, LATER, 'old'],
  ['in both at the same time', PAST, PAST, 'here'],
])('keeps the version of a record that was changed last: %s', async (_, hereAt, oldAt, expected) => {
  const { id } = await new ItemRepository(here).create({ name: 'Drill' });
  await shareWithOld();
  await here.execute("UPDATE items SET name = 'here', notes = 'here' WHERE id = ?;", [id]);
  await old.execute("UPDATE items SET name = 'old', notes = 'old' WHERE id = ?;", [id]);
  await stamp(here, 'items', id, hereAt);
  await stamp(old, 'items', id, oldAt);
  await mergeOld();
  expect(await valuesOf(here, 'SELECT name || notes AS v FROM items;')).toEqual([expected + expected]);
});

it('deletes nothing here because it was deleted in the old database', async () => {
  const items = new ItemRepository(here);
  const { id } = await items.create({ name: 'Drill' });
  await stamp(here, 'items', id, PAST);
  await shareWithOld();
  await new ItemRepository(old).hardDelete(id);
  await mergeOld();
  expect(await valuesOf(here, 'SELECT name AS v FROM items;')).toEqual(['Drill']);
});

it('does not bring back what was deleted here later, or what belonged to it', async () => {
  const { id } = await new ItemRepository(here).create({ name: 'Drill', quantity: 3 });
  const kept = await new ItemRepository(here).create({ name: 'Saw' });
  await here.execute("INSERT INTO item_aliases (id, item_id, alias) VALUES ('a', ?, 'cutter');", [kept.id]);
  await shareWithOld();
  await new ItemRepository(here).hardDelete(id);
  await here.execute('DELETE FROM item_aliases;');
  await here.execute("INSERT INTO tombstones (table_name, id, deleted_at) VALUES ('item_aliases', 'a', ?);", [
    Date.now() + 1000,
  ]);
  await mergeOld();
  expect(await valuesOf(here, 'SELECT name AS v FROM items;')).toEqual(['Saw']);
  expect(await valuesOf(here, 'SELECT count(*) AS v FROM item_aliases;')).toEqual([0]);
  expect(await valuesOf(here, `SELECT count(*) AS v FROM stock_batches WHERE item_id = '${id}';`)).toEqual([
    0,
  ]);
});

it('keeps the stock of a new item whose location was deleted here, and does not count other stock twice', async () => {
  const shed = await new LocationRepository(here).create({ name: 'Shed' });
  const drill = await new ItemRepository(here).create({ name: 'Drill', quantity: 5, locationId: shed.id });
  await shareWithOld();
  await new ItemRepository(old).create({ name: 'Saw', quantity: 7, locationId: shed.id });
  await new LocationRepository(here).delete(shed.id);
  await stamp(old, 'items', drill.id, PAST);
  await mergeOld();
  expect(
    await valuesOf(
      here,
      `SELECT i.name || ' ' || i.quantity || ' ' || l.name AS v
         FROM items i JOIN locations l ON l.id = i.location_id ORDER BY i.name;`,
    ),
  ).toEqual(['Drill 5 Unassigned', 'Saw 7 Shed']);
  expect(
    await valuesOf(
      here,
      `SELECT location_id AS v FROM stock_batches WHERE item_id = '${drill.id}' AND quantity > 0;`,
    ),
  ).toEqual([UNASSIGNED_LOCATION_ID]);
  // Every other device has to learn that it is back.
  expect(
    await valuesOf(here, "SELECT count(*) AS v FROM tombstones WHERE table_name = 'locations';"),
  ).toEqual([0]);
});

it('takes a new item whose base item was deleted here, on its own', async () => {
  const base = await new ItemRepository(here).create({ name: 'Paint' });
  await shareWithOld();
  const variant = await new ItemRepository(old).create({ name: 'Paint, red' });
  await old.execute('UPDATE items SET parent_id = ? WHERE id = ?;', [base.id, variant.id]);
  await new ItemRepository(here).hardDelete(base.id);
  await stamp(old, 'items', base.id, PAST);
  await mergeOld();
  expect(await valuesOf(here, "SELECT name || coalesce(parent_id, '') AS v FROM items;")).toEqual([
    'Paint, red',
  ]);
});

it('keeps the history here when the old app cleared its own', async () => {
  const { id } = await new ItemRepository(here).create({ name: 'Drill' });
  await shareWithOld();
  const before = await valuesOf(here, 'SELECT id AS v FROM item_history ORDER BY id;');
  expect(before.length).toBeGreaterThan(0);
  await old.execute(
    "INSERT INTO item_history (id, item_id, action, created_at) VALUES ('clear', ?, 'HISTORY_CLEARED', ?);",
    [id, Date.now() + 1000],
  );
  await mergeOld();
  expect(await valuesOf(here, "SELECT id AS v FROM item_history WHERE id <> 'clear' ORDER BY id;")).toEqual(
    before,
  );
});

it('changes nothing the second time', async () => {
  const shed = await new LocationRepository(old).create({ name: 'Shed' });
  await new ItemRepository(old).create({ name: 'Saw', quantity: 7, locationId: shed.id });
  await mergeOld();
  const once = await buildLocalSnapshot(here, 0);
  await mergeOld();
  expect(await buildLocalSnapshot(here, 0)).toEqual(once);
});

it('writes only the photos that a record here names, and reports only those', async () => {
  expect(await mergeOld()).toMatchObject({ images: 1, imagesMissed: 0 });
  expect(writeImageFiles).toHaveBeenCalledWith([named('kept.webp')]);
});

it('leaves a loss of the database here open, because the photos of that one can still be needed', async () => {
  const marker = {
    version: 1,
    lastSeenAt: 1,
    lastKnownItems: 1,
    unacknowledgedLoss: null,
    keepsPhotos: true,
  } as const;
  writeDbPresence(marker);
  await mergeOld();
  expect(readDbPresence()).toEqual(marker);
});
