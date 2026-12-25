/**
 * Opt-in write tests over the SYNTHETIC fixture (made-up parts, no real or personal data).
 *
 * Two layers:
 *   1. The pure-ish mutation core ({@link applyOperation}) — success, not-found, and the
 *      domain rejections (wrong tracking mode, below-zero, non-integer) mapped to typed
 *      {@link WriteError}s.
 *   2. The **gold round-trip**: a bridge write must reach the PWA with NO drift. We simulate a
 *      device (the fixture), have the bridge apply a write through {@link executeWrite}, then run
 *      the app's REAL §7.3 `reconcile` + `applyPlan` against the bridge's written snapshot and
 *      assert the change converges — LWW for a discrete quantity, Delta-CRDT replay for a gauge —
 *      and is idempotent. This proves the "bridge as a peer device" design end-to-end through the
 *      same merge code the app uses, never a fork.
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ITEM_HISTORY_TABLE, STOCK_DELTAS_TABLE, SYNC_TABLES } from '@/db/repositories';
import { ADMIN_USER_ID, SYSTEM_USER_ID } from '@/db/repositories/constants';
import { UserRepository } from '@/db/repositories/UserRepository.ts';
import { runMigrations } from '@/db/migrations/engine';
import { migrations } from '@/db/migrations';
import { toCheckout } from './api/dto.ts';
import { ItemRepository } from '@/db/repositories/ItemRepository.ts';
import { CheckoutRepository } from '@/db/repositories/CheckoutRepository.ts';
import { reconcile } from '@/features/sync/reconcile';
import { applyPlan, buildLocalSnapshot, buildSchemaDictionary } from '@/features/sync/snapshot';
import { snapshotToBackupJson } from '@/features/sync/backup';
import type { IDatabaseDriver } from '@/db/rpc/driver';
import { createNodeDriver } from './node-driver.ts';
import { hydrateFromJson, type HydrateResult } from './hydrate.ts';
import { createVirtualSnapshot } from './fixtures/virtual-snapshot.ts';
import { SNAPSHOT_PUBLISH_ATTEMPTS } from './snapshot-io.ts';
import {
  applyOperation,
  createWriteExecutor,
  executeWrite,
  MAX_BORROWER_NAME_LENGTH,
  MAX_NOTE_LENGTH,
  WriteError,
} from './write.ts';

const FIXTURE_URL = new URL('./fixtures/synthetic-snapshot.json', import.meta.url);
const DICTIONARY_TABLES = [...SYNC_TABLES, ITEM_HISTORY_TABLE, STOCK_DELTAS_TABLE];
/**
 * The actor every write in this file is attributed to. Since issue #79 the bridge writes as the
 * owner of the token that authorised the request; these tests drive the layer below that, so they
 * name an actor explicitly — which is exactly the point of making it a required argument.
 */
const ACTOR = ADMIN_USER_ID;

async function fixtureJson(): Promise<string> {
  return readFile(fileURLToPath(FIXTURE_URL), 'utf8');
}

async function quantityOf(driver: IDatabaseDriver, id: string): Promise<number> {
  const item = await new ItemRepository(driver).getById(id);
  return item!.quantity;
}

// --- the pure mutation core -------------------------------------------------------

describe('applyOperation', () => {
  let hydrated: HydrateResult;
  beforeEach(async () => {
    hydrated = await hydrateFromJson(await fixtureJson());
  });
  afterEach(async () => {
    await hydrated.driver.close();
  });

  it('adjusts a DISCRETE quantity up and logs it', async () => {
    const { item } = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-quantity',
        itemId: 'item-m3-bolt',
        delta: 5,
      },
      ACTOR,
    );
    expect(item.quantity).toBe(47);
    const history = await hydrated.driver.query<{ action: string; quantity_delta: number }>(
      "SELECT action, quantity_delta FROM item_history WHERE item_id = 'item-m3-bolt' ORDER BY created_at DESC LIMIT 1;",
    );
    expect(history[0]?.action).toBe('QUANTITY_CHANGE');
    expect(Number(history[0]?.quantity_delta)).toBe(5);
  });

  // Issue #79: the bridge used to attribute every write to System because a shared token named
  // nobody. It now writes as the owner of the presented token, which is the whole point of the
  // per-user credential — the ledger has to say who, not merely what.
  it('attributes the ledger entry to the actor it was given, not to System', async () => {
    const actor = await new UserRepository(hydrated.driver).create({
      username: 'kit',
      displayName: 'Kit Alvarez',
    });
    await applyOperation(
      hydrated.driver,
      { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1 },
      actor.id,
    );
    const history = await hydrated.driver.query<{ actor_user_id: string }>(
      "SELECT actor_user_id FROM item_history WHERE item_id = 'item-m3-bolt' ORDER BY created_at DESC LIMIT 1;",
    );
    expect(history[0]?.actor_user_id).toBe(actor.id);
    expect(history[0]?.actor_user_id).not.toBe(SYSTEM_USER_ID);
  });

  it('adjusts a DISCRETE quantity down', async () => {
    const { item } = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-quantity',
        itemId: 'item-m3-bolt',
        delta: -2,
      },
      ACTOR,
    );
    expect(item.quantity).toBe(40);
  });

  it('rejects an unknown item with a 404 WriteError', async () => {
    await expect(
      applyOperation(hydrated.driver, { kind: 'adjust-quantity', itemId: 'nope', delta: 1 }, ACTOR),
    ).rejects.toMatchObject({ name: 'WriteError', status: 404, code: 'not_found' });
  });

  it('rejects a below-zero adjustment with a 422 and the app’s own message', async () => {
    const err = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-quantity',
        itemId: 'item-esp32', // total 7
        delta: -10,
      },
      ACTOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WriteError);
    expect(err.status).toBe(422);
    expect(err.code).toBe('unprocessable');
    expect(err.message).toMatch(/below zero/i);
  });

  it('rejects a non-integer delta with a 422', async () => {
    await expect(
      applyOperation(hydrated.driver, { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1.5 }, ACTOR),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('rejects a note longer than the documented bound with a 422', async () => {
    // The bound lives here, in the shared core, so BOTH write surfaces (HTTP and the MCP tools)
    // honour it — an unbounded string must never reach the history ledger.
    const err = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-quantity',
        itemId: 'item-m3-bolt',
        delta: 1,
        note: 'x'.repeat(MAX_NOTE_LENGTH + 1),
      },
      ACTOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WriteError);
    expect(err.status).toBe(422);
  });

  it('accepts a note exactly at the bound', async () => {
    const { item } = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-quantity',
        itemId: 'item-m3-bolt',
        delta: 1,
        note: 'x'.repeat(MAX_NOTE_LENGTH),
      },
      ACTOR,
    );
    expect(item.id).toBe('item-m3-bolt');
  });

  // --- loans (issue #142) ---------------------------------------------------------

  it('checks an item out to a new contact, drawing the units down', async () => {
    const { item, checkout } = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 2 },
      ACTOR,
    );
    expect(item.quantity).toBe(40); // 42 - 2, out with the borrower
    expect(checkout).not.toBeNull();
    expect(checkout!.itemId).toBe('item-m3-bolt');
    expect(checkout!.borrowerType).toBe('contact');
    expect(checkout!.returnedAt).toBeNull();
    const history = await hydrated.driver.query<{ action: string }>(
      "SELECT action FROM item_history WHERE item_id = 'item-m3-bolt' ORDER BY created_at DESC LIMIT 1;",
    );
    expect(history[0]?.action).toBe('CHECKED_OUT');
  });

  it('rejects an over-long borrower name with a 422', async () => {
    // `contactName` CREATES a row and lands in the ledger note, so it is bounded for the same
    // reason a note is — the MCP transport has no body cap to fall back on.
    await expect(
      applyOperation(
        hydrated.driver,
        {
          kind: 'check-out',
          itemId: 'item-m3-bolt',
          contactName: 'x'.repeat(MAX_BORROWER_NAME_LENGTH + 1),
        },
        ACTOR,
      ),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('anchors a yyyy-MM-dd due date at local end-of-day, as the app does', async () => {
    const { checkout } = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', dueDate: '2026-08-14' },
      ACTOR,
    );
    // Not midnight UTC: a deadline belongs to the borrower's own day (issue #318), so the
    // instant read back as a *local* calendar day must still be the 14th.
    expect(checkout!.dueDate).toBe(new Date('2026-08-14T23:59:59').getTime());
  });

  it('rejects a due date that is not a plain calendar day with a 422', async () => {
    // The last two are the ones a shape check alone would miss: `Date` rolls a non-existent day
    // forward, so 31 February would silently become 3 March.
    for (const dueDate of [
      '14 August 2026',
      '2026-08-14T12:00:00Z',
      'tomorrow',
      '2026-02-31',
      '2026-13-01',
    ]) {
      await expect(
        applyOperation(
          hydrated.driver,
          { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', dueDate },
          ACTOR,
        ),
      ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
    }
  });

  it('rejects a check-out with no borrower, in the app’s own words', async () => {
    const err = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt' },
      ACTOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WriteError);
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/borrower/i);
  });

  it('rejects a check-out of more than is on hand with a 422', async () => {
    await expect(
      applyOperation(
        hydrated.driver,
        { kind: 'check-out', itemId: 'item-esp32', contactName: 'Sam Okafor', quantity: 99 },
        ACTOR,
      ),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('checks the item’s single open loan back in without being told which', async () => {
    await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 2 },
      ACTOR,
    );
    const { item, checkout } = await applyOperation(
      hydrated.driver,
      { kind: 'check-in', itemId: 'item-m3-bolt', note: 'All back' },
      ACTOR,
    );
    expect(item.quantity).toBe(42); // restored
    expect(checkout!.returnedAt).not.toBeNull(); // RETURNED is derived from this
    expect(checkout!.returnNote).toBe('All back');
  });

  it('hands back part of a loan and leaves it open with the rest out (issue #662)', async () => {
    const lent = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 6 },
      ACTOR,
    );
    expect(lent.item.quantity).toBe(36);

    const { item, checkout } = await applyOperation(
      hydrated.driver,
      { kind: 'check-in', itemId: 'item-m3-bolt', quantity: 2 },
      ACTOR,
    );

    expect(item.quantity).toBe(38); // only the two came back
    expect(checkout!.returnedAt).toBeNull(); // four are still with the borrower
    expect(checkout!.returnedQuantity).toBe(2);

    // …and the public DTO can say so. Without `returnedQuantity` an API consumer sees
    // `{ quantity: 6, status: 'OPEN', returnedAt: null }` — indistinguishable from a loan
    // nothing has come back from, with no field expressing that four are still out.
    const dto = toCheckout(checkout!);
    expect(dto.status).toBe('OPEN');
    expect(dto.quantity).toBe(6);
    expect(dto.returnedQuantity).toBe(2);
  });

  it('rejects returning more than a loan still has out with a 422', async () => {
    await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 2 },
      ACTOR,
    );
    await expect(
      applyOperation(hydrated.driver, { kind: 'check-in', itemId: 'item-m3-bolt', quantity: 5 }, ACTOR),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('refuses to guess when the item has more than one open loan', async () => {
    for (const contactName of ['Sam Okafor', 'Ada Quinn']) {
      await applyOperation(
        hydrated.driver,
        { kind: 'check-out', itemId: 'item-m3-bolt', contactName, quantity: 1 },
        ACTOR,
      );
    }
    const err = await applyOperation(
      hydrated.driver,
      { kind: 'check-in', itemId: 'item-m3-bolt' },
      ACTOR,
    ).catch((e) => e);
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/checkoutId/);
  });

  it('closes the named loan when there are several', async () => {
    const first = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 1 },
      ACTOR,
    );
    await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Ada Quinn', quantity: 3 },
      ACTOR,
    );
    const { item, checkout } = await applyOperation(
      hydrated.driver,
      { kind: 'check-in', itemId: 'item-m3-bolt', checkoutId: first.checkout!.id },
      ACTOR,
    );
    expect(checkout!.id).toBe(first.checkout!.id);
    expect(item.quantity).toBe(39); // 42 - 1 - 3, then the 1 comes back
  });

  it('rejects a check-in for an item that is not on loan with a 422', async () => {
    await expect(
      applyOperation(hydrated.driver, { kind: 'check-in', itemId: 'item-m3-bolt' }, ACTOR),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('rejects a checkoutId belonging to a different item with a 404', async () => {
    const other = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-esp32', contactName: 'Sam Okafor', quantity: 1 },
      ACTOR,
    );
    // Naming another item's loan under /items/item-m3-bolt/check-in is a mistake, not a licence
    // to return that other item.
    await expect(
      applyOperation(
        hydrated.driver,
        { kind: 'check-in', itemId: 'item-m3-bolt', checkoutId: other.checkout!.id },
        ACTOR,
      ),
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect((await new ItemRepository(hydrated.driver).getById('item-esp32'))!.quantity).toBe(6);
  });

  it('rejects re-returning an already-returned loan with a 422', async () => {
    const lent = await applyOperation(
      hydrated.driver,
      { kind: 'check-out', itemId: 'item-m3-bolt', contactName: 'Sam Okafor', quantity: 1 },
      ACTOR,
    );
    await applyOperation(
      hydrated.driver,
      { kind: 'check-in', itemId: 'item-m3-bolt', checkoutId: lent.checkout!.id },
      ACTOR,
    );
    await expect(
      applyOperation(
        hydrated.driver,
        { kind: 'check-in', itemId: 'item-m3-bolt', checkoutId: lent.checkout!.id },
        ACTOR,
      ),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  // --- moving stock between locations (issue #142) ---------------------------------

  it('moves stock between placements, leaving the total alone', async () => {
    // item-esp32 is split 5 at Shelf 2 (its home) and 2 at Bin 4.
    const { item } = await applyOperation(
      hydrated.driver,
      {
        kind: 'transfer-stock',
        itemId: 'item-esp32',
        fromLocationId: 'loc-shelf-2',
        toLocationId: 'loc-bin-4',
        quantity: 3,
      },
      ACTOR,
    );
    expect(item.quantity).toBe(7); // a move, not a change in how much there is
    const placements = await new ItemRepository(hydrated.driver).listStock('item-esp32');
    const at = (id: string) => placements.find((p) => p.locationId === id)?.quantity ?? 0;
    expect(at('loc-shelf-2')).toBe(2);
    expect(at('loc-bin-4')).toBe(5);
  });

  it('refuses a transfer larger than the source holds rather than moving part of it', async () => {
    // The repository clamps for the UI's benefit; over the API a partial move would be a silent
    // wrong answer, so the shortfall is a 422 and NOTHING moves.
    const err = await applyOperation(
      hydrated.driver,
      {
        kind: 'transfer-stock',
        itemId: 'item-esp32',
        fromLocationId: 'loc-bin-4',
        toLocationId: 'loc-shelf-2',
        quantity: 10,
      },
      ACTOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WriteError);
    expect(err.status).toBe(422);
    const placements = await new ItemRepository(hydrated.driver).listStock('item-esp32');
    expect(placements.find((p) => p.locationId === 'loc-bin-4')?.quantity).toBe(2); // untouched
  });

  it('rejects a fractional or non-positive transfer quantity with a 422', async () => {
    for (const quantity of [0, -1, 1.5]) {
      await expect(
        applyOperation(
          hydrated.driver,
          {
            kind: 'transfer-stock',
            itemId: 'item-esp32',
            fromLocationId: 'loc-shelf-2',
            toLocationId: 'loc-bin-4',
            quantity,
          },
          ACTOR,
        ),
      ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
    }
  });

  it('rejects a gauge adjustment on a DISCRETE item with a 422', async () => {
    const err = await applyOperation(
      hydrated.driver,
      {
        kind: 'adjust-gauge',
        itemId: 'item-m3-bolt',
        delta: -10,
      },
      ACTOR,
    ).catch((e) => e);
    expect(err).toBeInstanceOf(WriteError);
    expect(err.status).toBe(422);
    expect(err.message).toMatch(/CONSUMABLE_GAUGE/);
  });
});

// --- the executeWrite orchestrator (injected in-memory file) ----------------------

describe('executeWrite', () => {
  it('applies the mutation and writes the merged snapshot back atomically', async () => {
    const file = createVirtualSnapshot(await fixtureJson());
    const result = await executeWrite({
      actorUserId: ACTOR,
      snapshotPath: '/virtual/itemgubbins-sync.json',
      op: { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 5, note: 'restock' },
      io: file.io,
    });
    expect(result.item.id).toBe('item-m3-bolt');
    expect(result.item.quantity).toBe(47);
    expect(result.checkout).toBeNull(); // a stock adjustment opens no loan

    // The written-back snapshot, re-hydrated, must carry the new quantity AND the ledger entry.
    const after = await hydrateFromJson(file.read());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(47);
    const log = await after.driver.query(
      "SELECT 1 FROM item_history WHERE item_id = 'item-m3-bolt' AND action = 'QUANTITY_CHANGE';",
    );
    expect(log.length).toBe(1);
    await after.driver.close();
  });

  it('surfaces a read failure as a 503 (snapshot briefly unavailable)', async () => {
    await expect(
      executeWrite({
        actorUserId: ACTOR,
        snapshotPath: '/virtual/missing.json',
        op: { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1 },
        io: {
          readSnapshot: async () => {
            throw new Error('ENOENT');
          },
        },
      }),
    ).rejects.toMatchObject({ status: 503, code: 'snapshot_unavailable' });
  });

  it('serialises concurrent writes so neither is lost', async () => {
    const file = createVirtualSnapshot(await fixtureJson());
    const execute = createWriteExecutor('/virtual/itemgubbins-sync.json', file.io);
    // Fire two +1 writes without awaiting between them; serialisation must apply both.
    await Promise.all([
      execute({ kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1 }, ACTOR),
      execute({ kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1 }, ACTOR),
    ]);
    const after = await hydrateFromJson(file.read());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(44); // 42 + 1 + 1, none lost
    await after.driver.close();
  });

  // --- the cross-process precondition (issue #549) ---------------------------------

  it('re-reads and re-applies when another process replaced the snapshot mid-write', async () => {
    const file = createVirtualSnapshot(await fixtureJson());

    // What the writer the mutex CANNOT reach publishes — the PWA's folder sync, or a second bridge
    // process. Its change is on a different item, so losing it would be unambiguous. Built up
    // front so the interference itself is a plain assignment and cannot perturb the timing.
    const other = await hydrateFromJson(file.read());
    await new ItemRepository(other.driver).adjustQuantity('item-m3-washer', 7, SYSTEM_USER_ID);
    const theirs = snapshotToBackupJson(await buildLocalSnapshot(other.driver));
    await other.driver.close();

    // They publish exactly once, while our first attempt is hydrating.
    let interfered = false;
    const io = {
      ...file.io,
      readSnapshot: async (path: string) => {
        const read = await file.io.readSnapshot!(path);
        if (!interfered) {
          interfered = true;
          file.replace(theirs);
        }
        return read;
      },
    };

    await executeWrite({
      actorUserId: ACTOR,
      snapshotPath: '/virtual/itemgubbins-sync.json',
      op: { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 5 },
      io,
    });

    expect(file.conflicts()).toBe(1); // the first publish was refused, not applied
    const after = await hydrateFromJson(file.read());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(47); // our change landed
    expect(await quantityOf(after.driver, 'item-m3-washer')).toBe(107); // ...and theirs survived
    await after.driver.close();
  });

  it('gives up with a 409 rather than overwrite when it keeps losing the race', async () => {
    const file = createVirtualSnapshot(await fixtureJson());
    const before = file.read();
    const io = {
      ...file.io,
      // A writer that republishes on every read — the precondition can never hold.
      readSnapshot: async (path: string) => {
        const snapshot = await file.io.readSnapshot!(path);
        file.replace(file.read());
        return snapshot;
      },
    };

    await expect(
      executeWrite({
        actorUserId: ACTOR,
        snapshotPath: '/virtual/itemgubbins-sync.json',
        op: { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 5 },
        io,
      }),
    ).rejects.toMatchObject({ status: 409, code: 'conflict' });
    expect(file.conflicts()).toBe(SNAPSHOT_PUBLISH_ATTEMPTS);
    expect(file.read()).toBe(before); // nothing was overwritten
  });
});

// --- idempotency keys: a retry after a timeout must not apply twice (issue #567) ---

describe('idempotency keys', () => {
  /**
   * An executor over the shared virtual snapshot, wrapped so the test can also count *reads* —
   * the cheapest proof a replay never re-hydrated, since re-hydrating is the whole cost a key
   * exists to skip.
   */
  function inMemoryExecutor(initial: string): {
    execute: ReturnType<typeof createWriteExecutor>;
    stored: () => string;
    reads: () => number;
  } {
    const file = createVirtualSnapshot(initial);
    let reads = 0;
    const execute = createWriteExecutor('/virtual/itemgubbins-sync.json', {
      ...file.io,
      readSnapshot: async (path) => {
        reads += 1;
        return await file.io.readSnapshot!(path);
      },
    });
    return { execute, stored: file.read, reads: () => reads };
  }

  const bolt = { kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: 1 } as const;

  it('applies a repeated write once and replays the first result', async () => {
    const { execute, stored, reads } = inMemoryExecutor(await fixtureJson());
    const first = await execute(bolt, ACTOR, 'key-1');
    const second = await execute(bolt, ACTOR, 'key-1');

    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(second.result.item).toEqual(first.result.item); // the stored answer, not a new one
    expect(reads()).toBe(1); // the second call never re-read or re-hydrated the snapshot

    const after = await hydrateFromJson(stored());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(43); // 42 + 1, applied once
    await after.driver.close();
  });

  it('applies twice when the retry forgets to reuse the key — the defect the key exists for', async () => {
    const { execute, stored } = inMemoryExecutor(await fixtureJson());
    await execute(bolt, ACTOR, 'key-1');
    await execute(bolt, ACTOR, 'key-2');

    const after = await hydrateFromJson(stored());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(44);
    await after.driver.close();
  });

  it('joins a repeat that arrives while the first write is still running', async () => {
    const { execute, stored } = inMemoryExecutor(await fixtureJson());
    // Fired without awaiting between them: the mutex alone would serialise these into two
    // applications; the shared key must collapse them into one.
    const [first, second] = await Promise.all([execute(bolt, ACTOR, 'key-1'), execute(bolt, ACTOR, 'key-1')]);
    expect([first.replayed, second.replayed].filter(Boolean)).toHaveLength(1);

    const after = await hydrateFromJson(stored());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(43);
    await after.driver.close();
  });

  it('refuses a key reused for a different change with a 422', async () => {
    const { execute } = inMemoryExecutor(await fixtureJson());
    await execute(bolt, ACTOR, 'key-1');
    await expect(
      execute({ kind: 'adjust-quantity', itemId: 'item-m3-bolt', delta: -5 }, ACTOR, 'key-1'),
    ).rejects.toMatchObject({ status: 422, code: 'unprocessable' });
  });

  it('does not remember a rejected write, so a corrected retry under the same key still runs', async () => {
    const { execute, stored } = inMemoryExecutor(await fixtureJson());
    await expect(
      execute({ kind: 'adjust-quantity', itemId: 'no-such-item', delta: 1 }, ACTOR, 'key-1'),
    ).rejects.toMatchObject({ status: 404 });
    // A different body under the same key would be a conflict had the failure been remembered.
    const retry = await execute(bolt, ACTOR, 'key-1');
    expect(retry.replayed).toBe(false);

    const after = await hydrateFromJson(stored());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(43);
    await after.driver.close();
  });

  it('scopes a key to its actor, so two callers picking the same one do not collide', async () => {
    const { execute, stored } = inMemoryExecutor(await fixtureJson());
    await execute(bolt, ACTOR, 'shared');
    const other = await execute(bolt, SYSTEM_USER_ID, 'shared');
    expect(other.replayed).toBe(false);

    const after = await hydrateFromJson(stored());
    expect(await quantityOf(after.driver, 'item-m3-bolt')).toBe(44); // both applied
    await after.driver.close();
  });
});

// --- the gold round-trip: no drift through the real sync merge --------------------

describe('round-trip through the app’s §7.3 reconcile (no drift)', () => {
  /** Simulate a bridge write: hydrate the on-disk snapshot, apply, and return the snapshot it
   * writes back (what the PWA will later fetch as its "remote"). */
  async function bridgeWriteBack(
    onDiskJson: string,
    op: Parameters<typeof executeWrite>[0]['op'],
  ): Promise<{ json: string; bridge: HydrateResult }> {
    const file = createVirtualSnapshot(onDiskJson);
    await executeWrite({
      actorUserId: ACTOR,
      snapshotPath: '/virtual/itemgubbins-sync.json',
      op,
      io: file.io,
    });
    return { json: file.read(), bridge: await hydrateFromJson(file.read()) };
  }

  it('carries a discrete check-out to the PWA via LWW, idempotently', async () => {
    // The PWA's own database (a device), and the snapshot currently on the shared folder.
    const pwa = await hydrateFromJson(await fixtureJson());
    const dictionary = await buildSchemaDictionary(pwa.driver, DICTIONARY_TABLES);
    const onDisk = snapshotToBackupJson(await buildLocalSnapshot(pwa.driver));

    // The bridge checks out 2 (delta -2) and writes the merged snapshot back.
    const { json: bridgeJson, bridge } = await bridgeWriteBack(onDisk, {
      kind: 'adjust-quantity',
      itemId: 'item-m3-bolt',
      delta: -2,
    });
    expect(await quantityOf(bridge.driver, 'item-m3-bolt')).toBe(40);

    // The PWA syncs: fetch the bridge's snapshot, reconcile against local, apply. This is the
    // app's real merge path — the bridge never touches it.
    const remote = JSON.parse(bridgeJson);
    const local = await buildLocalSnapshot(pwa.driver);
    const plan = reconcile(local, remote, { offset: 0, dictionary });
    await applyPlan(pwa.driver, plan, dictionary);
    expect(await quantityOf(pwa.driver, 'item-m3-bolt')).toBe(40); // REMOTE_WINS, no drift

    // Re-running the same sync is a no-op (idempotent — equal clocks resolve REMOTE without change).
    const plan2 = reconcile(await buildLocalSnapshot(pwa.driver), remote, { offset: 0, dictionary });
    await applyPlan(pwa.driver, plan2, dictionary);
    expect(await quantityOf(pwa.driver, 'item-m3-bolt')).toBe(40);

    await pwa.driver.close();
    await bridge.driver.close();
  });

  it('carries a loan and its return to the PWA, idempotently (issue #142)', async () => {
    const pwa = await hydrateFromJson(await fixtureJson());
    const dictionary = await buildSchemaDictionary(pwa.driver, DICTIONARY_TABLES);
    const onDisk = snapshotToBackupJson(await buildLocalSnapshot(pwa.driver));

    // The bridge lends 2 out. A loan is not one row: it inserts a `checkouts` row (and a
    // `contacts` row for the new borrower) as well as drawing the stock down, so this is the
    // check that the whole set travels, not just the quantity.
    const { json: lentJson, bridge } = await bridgeWriteBack(onDisk, {
      kind: 'check-out',
      itemId: 'item-m3-bolt',
      contactName: 'Sam Okafor',
      quantity: 2,
    });
    expect(await quantityOf(bridge.driver, 'item-m3-bolt')).toBe(40);

    const lentRemote = JSON.parse(lentJson);
    const lentPlan = reconcile(await buildLocalSnapshot(pwa.driver), lentRemote, { offset: 0, dictionary });
    await applyPlan(pwa.driver, lentPlan, dictionary);
    expect(await quantityOf(pwa.driver, 'item-m3-bolt')).toBe(40);
    const open = await new CheckoutRepository(pwa.driver).listOpen();
    expect(
      open.rows.map((r) => ({ itemId: r.itemId, borrowerName: r.borrowerName, quantity: r.quantity })),
    ).toEqual([{ itemId: 'item-m3-bolt', borrowerName: 'Sam Okafor', quantity: 2 }]);

    // Re-running the same sync changes nothing (equal clocks resolve REMOTE without a write).
    const replay = reconcile(await buildLocalSnapshot(pwa.driver), lentRemote, { offset: 0, dictionary });
    await applyPlan(pwa.driver, replay, dictionary);
    expect((await new CheckoutRepository(pwa.driver).listOpen()).rows).toHaveLength(1);

    // ...and the return travels the same way, closing that very loan on the PWA side.
    const { json: backJson, bridge: bridgeBack } = await bridgeWriteBack(lentJson, {
      kind: 'check-in',
      itemId: 'item-m3-bolt',
    });
    const backPlan = reconcile(await buildLocalSnapshot(pwa.driver), JSON.parse(backJson), {
      offset: 0,
      dictionary,
    });
    await applyPlan(pwa.driver, backPlan, dictionary);
    expect(await quantityOf(pwa.driver, 'item-m3-bolt')).toBe(42);
    expect((await new CheckoutRepository(pwa.driver).listOpen()).rows).toHaveLength(0);

    await pwa.driver.close();
    await bridge.driver.close();
    await bridgeBack.driver.close();
  });

  it('does NOT bulldoze a newer local edit (correct LWW direction)', async () => {
    const pwa = await hydrateFromJson(await fixtureJson());
    const dictionary = await buildSchemaDictionary(pwa.driver, DICTIONARY_TABLES);
    const onDisk = snapshotToBackupJson(await buildLocalSnapshot(pwa.driver));

    // The bridge writes back a -2 from the (now stale) on-disk state...
    const { json: bridgeJson, bridge } = await bridgeWriteBack(onDisk, {
      kind: 'adjust-quantity',
      itemId: 'item-m3-bolt',
      delta: -2,
    });

    // ...but the PWA meanwhile made a LATER local edit (+10), so its updated_at is newest.
    await new ItemRepository(pwa.driver).adjustQuantity('item-m3-bolt', 10);
    const localQtyAfterEdit = await quantityOf(pwa.driver, 'item-m3-bolt'); // 52

    const remote = JSON.parse(bridgeJson);
    const plan = reconcile(await buildLocalSnapshot(pwa.driver), remote, { offset: 0, dictionary });
    await applyPlan(pwa.driver, plan, dictionary);
    // The newer local edit wins LWW on the item_stock row, so the bridge's older -2 is not applied.
    expect(await quantityOf(pwa.driver, 'item-m3-bolt')).toBe(localQtyAfterEdit);

    await pwa.driver.close();
    await bridge.driver.close();
  });

  it('carries a gauge change to the PWA via the §7.3 Delta-CRDT replay', async () => {
    // Build a synthetic gauge item via the app's own create (so the schema/ledger invariant the
    // Delta-CRDT depends on is established the same way the app establishes it). The shared
    // fixture is all-DISCRETE and must stay so (its item count is asserted elsewhere). A gauge's
    // value is reached *via* adjustGauge — which logs the net-value deltas the §7.3 replay
    // reconstructs from — so we create it full (net = gross) then consume 400 to reach 600.
    const seed = createNodeDriver();
    await runMigrations(seed, migrations);
    const seedRepo = new ItemRepository(seed);
    const created = await seedRepo.create({
      name: 'Synthetic Solder Spool',
      trackingMode: 'CONSUMABLE_GAUGE',
      gauge: { unitOfMeasure: 'g', grossCapacity: 1000 },
    });
    const gauge = await seedRepo.adjustGauge(created.id, { delta: -400 }); // net 1000 → 600
    expect(gauge.gauge!.currentNetValue).toBe(600);
    const onDisk = snapshotToBackupJson(await buildLocalSnapshot(seed));
    await seed.close();

    // The PWA holds the same starting state.
    const pwa = await hydrateFromJson(onDisk);
    const dictionary = await buildSchemaDictionary(pwa.driver, DICTIONARY_TABLES);

    // The bridge consumes 150 (delta -150) → net 450.
    const { json: bridgeJson, bridge } = await bridgeWriteBack(onDisk, {
      kind: 'adjust-gauge',
      itemId: gauge.id,
      delta: -150,
    });
    const bridgeNet = (await new ItemRepository(bridge.driver).getById(gauge.id))!.gauge!.currentNetValue;
    expect(bridgeNet).toBe(450);

    // The PWA syncs: the gauge is present on both sides, so reconcile replays the merged
    // net-value deltas (incl. the bridge's) rather than LWW-ing the field — converging on 450.
    const remote = JSON.parse(bridgeJson);
    const plan = reconcile(await buildLocalSnapshot(pwa.driver), remote, { offset: 0, dictionary });
    expect(plan.gaugeResolutions.some((r) => r.itemId === gauge.id)).toBe(true);
    await applyPlan(pwa.driver, plan, dictionary);
    const pwaNet = (await new ItemRepository(pwa.driver).getById(gauge.id))!.gauge!.currentNetValue;
    expect(pwaNet).toBe(bridgeNet); // converged, no drift

    await pwa.driver.close();
    await bridge.driver.close();
  });
});
