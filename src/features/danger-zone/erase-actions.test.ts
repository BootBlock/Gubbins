import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { createMemoryDriver, type MemoryDriver } from '@/test/drivers/memory-driver';
import { runMigrations } from '@/db/migrations/engine';
import { migrations } from '@/db/migrations';
import { UNASSIGNED_LOCATION_ID } from '@/db/repositories/constants';
import { UNRESTRICTED_AUTHORITY } from '@/features/users/permissions';
import { eraseTargets, countTargets, type ErasePorts } from './erase-actions';

/** A minimal in-memory Storage stand-in (only the methods the engine uses). */
function fakeStorage(initial: Record<string, string> = {}): Storage {
  const map = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => (map.has(key) ? (map.get(key) as string) : null),
    key: (index: number) => [...map.keys()][index] ?? null,
    removeItem: (key: string) => {
      map.delete(key);
    },
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  } as Storage;
}

/** A live integer-ms timestamp counter so each seeded row is distinguishable. */
let seq = 1;
const nextId = (prefix: string) => `${prefix}-${seq++}`;

describe('eraseTargets (memory-driver integration)', () => {
  let driver: MemoryDriver;
  let deleteImageFiles: ReturnType<typeof vi.fn>;
  let deleteIdb: ReturnType<typeof vi.fn>;
  let local: Storage;

  /** Build the ports bag against the live driver + fakes. */
  function ports(localState?: Record<string, string>): ErasePorts {
    local = fakeStorage(localState);
    return { db: driver, deleteImageFiles, deleteIdb, local, authority: () => UNRESTRICTED_AUTHORITY };
  }

  async function count(table: string): Promise<number> {
    const row = await driver.queryOne<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table};`);
    return Number(row?.n ?? 0);
  }

  async function exec(sql: string, params?: readonly (string | number | null)[]): Promise<void> {
    await driver.execute(sql, params);
  }

  /** A custom (non-system) location. */
  async function makeLocation(name: string): Promise<string> {
    const id = nextId('loc');
    await exec('INSERT INTO locations (id, name, is_system) VALUES (?, ?, 0);', [id, name]);
    return id;
  }

  /** A supplier, named for the free-text dictionary key the repository would fold it onto. */
  async function makeSupplier(name: string): Promise<string> {
    const id = nextId('sup');
    await exec('INSERT INTO suppliers (id, name, name_key) VALUES (?, ?, ?);', [
      id,
      name,
      name.toLowerCase(),
    ]);
    return id;
  }

  /** An item at a location, optionally categorised. */
  async function makeItem(locationId: string, categoryId: string | null = null): Promise<string> {
    const id = nextId('item');
    await exec('INSERT INTO items (id, name, location_id, category_id) VALUES (?, ?, ?, ?);', [
      id,
      `Item ${id}`,
      locationId,
      categoryId,
    ]);
    return id;
  }

  beforeEach(async () => {
    seq = 1;
    driver = createMemoryDriver();
    await runMigrations(driver, migrations);
    deleteImageFiles = vi.fn(async () => {});
    deleteIdb = vi.fn(async () => {});
  });

  afterEach(async () => {
    await driver.close();
  });

  describe('items', () => {
    beforeEach(async () => {
      const loc = await makeLocation('Shelf A');
      const cat = nextId('cat');
      await exec('INSERT INTO categories (id, name) VALUES (?, ?);', [cat, 'Resistors']);
      const field = nextId('field');
      await exec('INSERT INTO field_defs (id, name, field_type) VALUES (?, ?, ?);', [
        field,
        'Resistance',
        'NUMBER',
      ]);
      await exec('INSERT INTO category_fields (id, category_id, def_id) VALUES (?, ?, ?);', [
        nextId('cf'),
        cat,
        field,
      ]);
      const item = await makeItem(loc, cat);

      // Children that should cascade away.
      await exec('INSERT INTO item_history (id, item_id, action) VALUES (?, ?, ?);', [
        nextId('hist'),
        item,
        'CREATED',
      ]);
      await exec('INSERT INTO item_images (id, item_id, full_res_opfs_path) VALUES (?, ?, ?);', [
        nextId('img'),
        item,
        'images/x.webp',
      ]);
      await exec('INSERT INTO item_field_values (id, item_id, def_id, value) VALUES (?, ?, ?, ?);', [
        nextId('ifv'),
        item,
        field,
        '100',
      ]);
      const tag = nextId('tag');
      await exec('INSERT INTO tags (id, name) VALUES (?, ?);', [tag, 'smd']);
      await exec('INSERT INTO item_tags (item_id, tag_id) VALUES (?, ?);', [item, tag]);
      const contact = nextId('contact');
      await exec('INSERT INTO contacts (id, name) VALUES (?, ?);', [contact, 'Alex']);
      await exec('INSERT INTO checkouts (id, item_id, contact_id) VALUES (?, ?, ?);', [
        nextId('co'),
        item,
        contact,
      ]);
      await exec(
        'INSERT INTO maintenance_schedules (id, item_id, name, basis, interval_days) VALUES (?, ?, ?, ?, ?);',
        [nextId('ms'), item, 'Calibrate', 'TIME', 30],
      );
      const supplier = await makeSupplier('Acme');
      await exec('INSERT INTO supplier_parts (id, item_id, supplier_id) VALUES (?, ?, ?);', [
        nextId('sp'),
        item,
        supplier,
      ]);

      // Lines that should SURVIVE but be unlinked.
      const project = nextId('proj');
      await exec('INSERT INTO projects (id, name) VALUES (?, ?);', [project, 'Build']);
      await exec(
        'INSERT INTO project_bom_lines (id, project_id, item_id, required_qty) VALUES (?, ?, ?, ?);',
        [nextId('bom'), project, item, 2],
      );
      const po = nextId('po');
      await exec('INSERT INTO purchase_orders (id, supplier_id) VALUES (?, ?);', [po, supplier]);
      await exec('INSERT INTO purchase_order_lines (id, po_id, item_id, ordered_qty) VALUES (?, ?, ?, ?);', [
        nextId('pol'),
        po,
        item,
        5,
      ]);
    });

    it('removes all items and cascades their children, but keeps unlinked BOM/PO lines and advances the watermark', async () => {
      const before = await driver.queryOne<{ n: number }>(
        'SELECT history_pruned_before AS n FROM sync_meta WHERE id = 1;',
      );

      await eraseTargets(['items'], { tombstone: false, now: 5_000 }, ports());

      expect(await count('items')).toBe(0);
      expect(await count('item_history')).toBe(0);
      expect(await count('item_images')).toBe(0);
      expect(await count('item_field_values')).toBe(0);
      expect(await count('item_tags')).toBe(0);
      expect(await count('checkouts')).toBe(0);
      expect(await count('maintenance_schedules')).toBe(0);
      expect(await count('supplier_parts')).toBe(0);

      // Lines survive with NULL item_id.
      expect(await count('project_bom_lines')).toBe(1);
      expect(await count('purchase_order_lines')).toBe(1);
      const bom = await driver.queryOne<{ item_id: string | null }>(
        'SELECT item_id FROM project_bom_lines LIMIT 1;',
      );
      expect(bom?.item_id).toBeNull();
      const pol = await driver.queryOne<{ item_id: string | null }>(
        'SELECT item_id FROM purchase_order_lines LIMIT 1;',
      );
      expect(pol?.item_id).toBeNull();

      // Watermark advanced.
      const after = await driver.queryOne<{ n: number }>(
        'SELECT history_pruned_before AS n FROM sync_meta WHERE id = 1;',
      );
      expect(Number(after?.n)).toBe(5_000);
      expect(Number(after?.n)).toBeGreaterThan(Number(before?.n));

      // The item photo's full-resolution file went with its row, by path.
      expect(deleteImageFiles).toHaveBeenCalledWith(['images/x.webp']);
    });

    it('writes NO tombstones when tombstone is off', async () => {
      await eraseTargets(['items'], { tombstone: false }, ports());
      expect(await count('tombstones')).toBe(0);
    });

    it('writes tombstones (but never for item_history) when tombstone is on', async () => {
      await eraseTargets(['items'], { tombstone: true }, ports());
      expect(await count('tombstones')).toBeGreaterThan(0);
      const historyTombstones = await driver.queryOne<{ n: number }>(
        "SELECT COUNT(*) AS n FROM tombstones WHERE table_name = 'item_history';",
      );
      expect(Number(historyTombstones?.n)).toBe(0);
      // The item_tags edge tombstone uses the composite key form.
      const edge = await driver.queryOne<{ id: string }>(
        "SELECT id FROM tombstones WHERE table_name = 'item_tags' LIMIT 1;",
      );
      expect(edge?.id).toContain('|');
    });
  });

  describe('suppliers', () => {
    /** A supplier carrying both a supplier part and a purchase order with a line. */
    async function seedSupplierWithHistory(): Promise<{ supplier: string; item: string }> {
      const loc = await makeLocation('Rack');
      const item = await makeItem(loc);
      const supplier = await makeSupplier('Acme');
      const part = nextId('sp');
      await exec('INSERT INTO supplier_parts (id, item_id, supplier_id) VALUES (?, ?, ?);', [
        part,
        item,
        supplier,
      ]);
      const po = nextId('po');
      await exec('INSERT INTO purchase_orders (id, supplier_id) VALUES (?, ?);', [po, supplier]);
      await exec(
        'INSERT INTO purchase_order_lines (id, po_id, item_id, supplier_part_id, ordered_qty) VALUES (?, ?, ?, ?, ?);',
        [nextId('pol'), po, item, part, 5],
      );
      return { supplier, item };
    }

    it('removes suppliers and their parts, keeping the orders but unlinking them', async () => {
      await seedSupplierWithHistory();

      await eraseTargets(['suppliers'], { tombstone: false }, ports());

      expect(await count('suppliers')).toBe(0);
      expect(await count('supplier_parts')).toBe(0);
      // purchase_orders.supplier_id is ON DELETE SET NULL — the order records what was spent
      // and survives; only its supplier link goes. Its lines survive with it, unlinked from
      // the supplier parts that cascaded away.
      expect(await count('purchase_orders')).toBe(1);
      expect(await count('purchase_order_lines')).toBe(1);
      const linkedOrders = await driver.queryOne<{ n: number }>(
        'SELECT COUNT(*) AS n FROM purchase_orders WHERE supplier_id IS NOT NULL;',
      );
      expect(Number(linkedOrders?.n)).toBe(0);
      const linkedLines = await driver.queryOne<{ n: number }>(
        'SELECT COUNT(*) AS n FROM purchase_order_lines WHERE supplier_part_id IS NOT NULL;',
      );
      expect(Number(linkedLines?.n)).toBe(0);
      expect(await count('items')).toBe(1);
    });

    it('tombstones the suppliers and their parts — but not the surviving orders — when tombstone is on', async () => {
      await seedSupplierWithHistory();

      await eraseTargets(['suppliers'], { tombstone: true }, ports());

      for (const table of ['suppliers', 'supplier_parts']) {
        const row = await driver.queryOne<{ n: number }>(
          'SELECT COUNT(*) AS n FROM tombstones WHERE table_name = ?;',
          [table],
        );
        expect(Number(row?.n), table).toBeGreaterThan(0);
      }
      // The orders were never deleted, so tombstoning them would tell a peer to drop history.
      for (const table of ['purchase_orders', 'purchase_order_lines']) {
        const row = await driver.queryOne<{ n: number }>(
          'SELECT COUNT(*) AS n FROM tombstones WHERE table_name = ?;',
          [table],
        );
        expect(Number(row?.n), table).toBe(0);
      }
    });

    it('counts the suppliers, not their parts or orders', async () => {
      await seedSupplierWithHistory();
      await makeSupplier('Beta Supplies');

      const counts = await countTargets(['suppliers'], { db: driver, local: fakeStorage() });
      expect(counts.suppliers).toBe(2);
    });
  });

  describe('categories', () => {
    it('nulls items.category_id and removes category_fields + item_field_values', async () => {
      const loc = await makeLocation('Bin');
      const cat = nextId('cat');
      await exec('INSERT INTO categories (id, name) VALUES (?, ?);', [cat, 'Caps']);
      const field = nextId('field');
      await exec('INSERT INTO field_defs (id, name, field_type) VALUES (?, ?, ?);', [
        field,
        'Voltage',
        'NUMBER',
      ]);
      await exec('INSERT INTO category_fields (id, category_id, def_id) VALUES (?, ?, ?);', [
        nextId('cf'),
        cat,
        field,
      ]);
      const item = await makeItem(loc, cat);
      await exec('INSERT INTO item_field_values (id, item_id, def_id, value) VALUES (?, ?, ?, ?);', [
        nextId('ifv'),
        item,
        field,
        '25',
      ]);

      await eraseTargets(['categories'], { tombstone: true }, ports());

      expect(await count('categories')).toBe(0);
      expect(await count('category_fields')).toBe(0);
      expect(await count('item_field_values')).toBe(0);
      expect(await count('items')).toBe(1);
      const survivor = await driver.queryOne<{ category_id: string | null }>(
        'SELECT category_id FROM items LIMIT 1;',
      );
      expect(survivor?.category_id).toBeNull();
    });
  });

  describe('contacts', () => {
    it('removes contacts and their checkouts', async () => {
      const loc = await makeLocation('Drawer');
      const item = await makeItem(loc);
      const contact = nextId('contact');
      await exec('INSERT INTO contacts (id, name) VALUES (?, ?);', [contact, 'Sam']);
      await exec('INSERT INTO checkouts (id, item_id, contact_id) VALUES (?, ?, ?);', [
        nextId('co'),
        item,
        contact,
      ]);

      await eraseTargets(['contacts'], { tombstone: false }, ports());

      expect(await count('contacts')).toBe(0);
      expect(await count('checkouts')).toBe(0);
      expect(await count('items')).toBe(1);
    });
  });

  describe('locations', () => {
    it('deletes only empty non-system locations; keeps system + stock-holding ones', async () => {
      const empty = await makeLocation('Empty Shelf');
      const holding = await makeLocation('Busy Shelf');
      await makeItem(holding); // makes `holding` non-empty

      await eraseTargets(['locations'], { tombstone: false }, ports());

      // Empty custom location gone.
      expect(await driver.queryOne('SELECT 1 FROM locations WHERE id = ?;', [empty])).toBeUndefined();
      // Stock-holding custom location kept.
      expect(await driver.queryOne('SELECT 1 FROM locations WHERE id = ?;', [holding])).toBeDefined();
      // System location untouched.
      expect(
        await driver.queryOne('SELECT 1 FROM locations WHERE id = ?;', [UNASSIGNED_LOCATION_ID]),
      ).toBeDefined();
    });

    it('combined [items, locations] also removes the stock-holding location (items go first)', async () => {
      const holding = await makeLocation('Busy Shelf');
      await makeItem(holding);

      await eraseTargets(['items', 'locations'], { tombstone: false, now: 1 }, ports());

      expect(await count('items')).toBe(0);
      expect(await driver.queryOne('SELECT 1 FROM locations WHERE id = ?;', [holding])).toBeUndefined();
    });
  });

  describe('item-history', () => {
    it('advances the prune watermark to now', async () => {
      const loc = await makeLocation('Shelf');
      const item = await makeItem(loc);
      await exec('INSERT INTO item_history (id, item_id, action) VALUES (?, ?, ?);', [
        nextId('hist'),
        item,
        'CREATED',
      ]);

      await eraseTargets(['item-history'], { tombstone: false, now: 7_777 }, ports());

      expect(await count('item_history')).toBe(0);
      const row = await driver.queryOne<{ n: number }>(
        'SELECT history_pruned_before AS n FROM sync_meta WHERE id = 1;',
      );
      expect(Number(row?.n)).toBe(7_777);
    });
  });

  describe('local + sync-links targets', () => {
    it('removes local keys via local.removeItem', async () => {
      const p = ports({ 'itemgubbins:preferences': '{}', 'itemgubbins:keep': '1' });
      await eraseTargets(['preferences'], { tombstone: false }, p);
      expect(p.local.getItem('itemgubbins:preferences')).toBeNull();
      expect(p.local.getItem('itemgubbins:keep')).toBe('1');
    });

    it('bridge-token strips only that field, keeping the rest of the blob and its version', async () => {
      const blob = JSON.stringify({
        state: { bridgeToken: 'example-bridge-token', bridgeUrl: 'http://127.0.0.1:8787', mode: 'dark' },
        version: 3,
      });
      const p = ports({ 'itemgubbins:preferences': blob });

      await eraseTargets(['bridge-token'], { tombstone: false }, p);

      const after = JSON.parse(p.local.getItem('itemgubbins:preferences') as string);
      expect(after.state).toEqual({ bridgeUrl: 'http://127.0.0.1:8787', mode: 'dark' });
      // The envelope has to survive, or the next load migrates a v3 blob as though it were v0.
      expect(after.version).toBe(3);
    });

    it('bridge-token leaves an absent or unparseable preferences blob alone', async () => {
      const missing = ports({});
      await eraseTargets(['bridge-token'], { tombstone: false }, missing);
      expect(missing.local.getItem('itemgubbins:preferences')).toBeNull();

      const corrupt = ports({ 'itemgubbins:preferences': 'not json' });
      await eraseTargets(['bridge-token'], { tombstone: false }, corrupt);
      expect(corrupt.local.getItem('itemgubbins:preferences')).toBe('not json');
    });

    it('sync-links deletes itemgubbins-fs, clears tombstones and zeroes the sync cursor', async () => {
      // Seed a tombstone + non-zero sync cursor.
      await exec("INSERT INTO tombstones (table_name, id) VALUES ('items', 'x');");
      await exec(
        'UPDATE sync_meta SET last_sync_timestamp = 99, clock_offset = 5, history_pruned_before = 42 WHERE id = 1;',
      );

      await eraseTargets(['sync-links'], { tombstone: false }, ports());

      expect(await count('tombstones')).toBe(0);
      const meta = await driver.queryOne<{ ls: number; co: number; hp: number }>(
        'SELECT last_sync_timestamp AS ls, clock_offset AS co, history_pruned_before AS hp FROM sync_meta WHERE id = 1;',
      );
      expect(Number(meta?.ls)).toBe(0);
      expect(Number(meta?.co)).toBe(0);
      // history watermark must be left intact.
      expect(Number(meta?.hp)).toBe(42);
      expect(deleteIdb).toHaveBeenCalledWith('itemgubbins-fs');
    });
  });
});

describe('countTargets', () => {
  let driver: MemoryDriver;

  beforeEach(async () => {
    seq = 1;
    driver = createMemoryDriver();
    await runMigrations(driver, migrations);
  });

  afterEach(async () => {
    await driver.close();
  });

  it('counts DB rows for db targets and present keys for local targets', async () => {
    await driver.execute('INSERT INTO locations (id, name, is_system) VALUES (?, ?, 0);', ['l1', 'Shelf']);
    await driver.execute('INSERT INTO items (id, name, location_id) VALUES (?, ?, ?);', [
      'i1',
      'Widget',
      'l1',
    ]);
    const local = fakeStorage({ 'itemgubbins:preferences': '{}' });

    const counts = await countTargets(['items', 'preferences'], { db: driver, local });
    expect(counts.items).toBe(1);
    expect(counts.preferences).toBe(1);
  });

  it('counts a preference-field target only while the field actually holds something', async () => {
    const blob = (state: Record<string, unknown>) => JSON.stringify({ state, version: 3 });

    const set = fakeStorage({ 'itemgubbins:preferences': blob({ bridgeToken: 'example-bridge-token' }) });
    expect((await countTargets(['bridge-token'], { db: driver, local: set }))['bridge-token']).toBe(1);

    // Empty (and whitespace-only) is the "never configured" state, not a stored credential.
    const blank = fakeStorage({ 'itemgubbins:preferences': blob({ bridgeToken: '  ' }) });
    expect((await countTargets(['bridge-token'], { db: driver, local: blank }))['bridge-token']).toBe(0);

    const none = fakeStorage({});
    expect((await countTargets(['bridge-token'], { db: driver, local: none }))['bridge-token']).toBe(0);
  });
});
