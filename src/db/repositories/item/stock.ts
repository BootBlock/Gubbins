/**
 * Per-location stock & batch concern (spec §4 per-location ledger, Phases 25–29).
 *
 * Reads the `item_stock` and `stock_batches` ledgers for the per-location and
 * per-batch breakdowns, and the partial-move/quantity mutations that shift stock
 * between placements. `items.quantity` is a derived projection of these ledgers,
 * maintained by the recompute triggers — these methods never write it directly.
 */
import { DbError } from '../../errors';
import type { SqlStatement } from '../../rpc/driver';
import { planTransfer } from '@/features/inventory/stock';
import { isDefaultBatch, planBatchConsumption, planBatchSelection } from '@/features/inventory/batches';
import { effectiveUnitCost } from '@/features/inventory/supplier-cost';
import { fromStoredMoney, roundMoney } from '@/lib/money';
import { stockRowId } from '../stock';
import { preferredSupplierCostSql } from '../supplier-cost-sql';
import {
  addBatchStatement,
  consumeBatchStatements,
  placementDeltaStatements,
  readPlacementBatches,
  runStockDraw,
  stockBatchRowId,
} from '../stock-batches';
import type { Item, ItemStockPlacement, SellItemInput, WriteOffItemInput } from '../types';
import { historyStatement } from './history';
import type { Constructor } from './mixin';
import type { ItemCoreRepository } from './core';

/** A resolved outbound draw: the validated source, decrement statements, and the cost snapshot. */
interface OutboundDraw {
  readonly quantity: number;
  readonly fromLocationId: string;
  readonly fromBatchKey: string | null;
  readonly stockStatements: SqlStatement[];
  /**
   * The item's effective per-unit cost at the moment of the movement, or null when it has none
   * that can be booked — genuinely unpriced, or priced only by a supplier quoting a currency
   * other than the base, which is declined rather than mis-booked (issue #687).
   */
  readonly unitCostAtSale: number | null;
}

/** One DISCRETE placement at a location for the §4.4 per-location cycle count (Phase 26). */
export interface LocationStockLine {
  readonly itemId: string;
  readonly name: string;
  /** This location's on-hand quantity for the item — the expected blind-count value. */
  readonly quantity: number;
}

/** One batch of an item's stock at a location, for the §4 batch breakdown (Phase 28). */
export interface ItemBatchPlacement {
  readonly locationId: string;
  readonly locationName: string;
  readonly batchKey: string;
  readonly batchNumber: string | null;
  readonly lotNumber: string | null;
  readonly expiryDate: number | null;
  readonly quantity: number;
}

/** One DISCRETE batch at a location for the §4.4 batch-aware cycle count (Phase 28). */
export interface LocationBatchLine {
  readonly itemId: string;
  readonly name: string;
  readonly batchKey: string;
  readonly batchNumber: string | null;
  readonly lotNumber: string | null;
  readonly expiryDate: number | null;
  /** This lot's on-hand quantity at the location — the expected blind-count value. */
  readonly quantity: number;
}

/**
 * One SERIALISED instance sitting at a location — a line of the §4.4 presence audit
 * (issue #561).
 *
 * Deliberately not an `Item`. The count sheet renders a name and a serial number per
 * instance, and reading the audit as items meant projecting `ITEM_READ_COLUMNS` — every
 * instance's thumbnail BLOB included — for a location that may hold thousands of them, then
 * discarding all but three fields in JS. Same reasoning as
 * `ITEM_READ_COLUMNS_NO_THUMBNAIL` (issue #529), taken one step further because this read
 * needs no `Item` at all.
 */
export interface LocationSerialisedLine {
  readonly itemId: string;
  readonly name: string;
  readonly serialNo: number | null;
}

export function withStock<TBase extends Constructor<ItemCoreRepository>>(Base: TBase) {
  return class ItemStockRepository extends Base {
    /**
     * The per-location stock breakdown for an item (spec §4 per-location ledger, Phase
     * 25), busiest location first. Only placements actually holding stock are returned;
     * `items.quantity` is the sum of these. A single-location item yields one row.
     */
    async listStock(itemId: string): Promise<ItemStockPlacement[]> {
      const rows = await this.driver.query<{
        location_id: string;
        location_name: string;
        quantity: number;
      }>(
        `SELECT s.location_id, l.name AS location_name, s.quantity
         FROM item_stock s JOIN locations l ON l.id = s.location_id
         WHERE s.item_id = ? AND s.quantity > 0
         ORDER BY s.quantity DESC, l.name COLLATE NOCASE ASC;`,
        [itemId],
      );
      return rows.map((r) => ({
        locationId: r.location_id,
        locationName: r.location_name,
        quantity: Number(r.quantity),
      }));
    }

    /**
     * The DISCRETE placements physically sitting *at* a location (spec §4.4 per-location
     * cycle count, Phase 26), busiest first. Unlike `list({ locationId })` — which filters
     * on the item's *primary* `location_id` and reports the item's grand total — this reads
     * the `item_stock` ledger, so it correctly includes an item whose primary location is
     * elsewhere but which holds a secondary placement here, and reports *this location's*
     * quantity as the expected count. SERIALISED instances (audited by presence), gauges and
     * unlimited-supply items (an infinite source is not counted, Phase 82) are excluded — only
     * finite DISCRETE quantities are blind-counted.
     */
    async listStockAtLocation(locationId: string): Promise<LocationStockLine[]> {
      const rows = await this.driver.query<{
        item_id: string;
        item_name: string;
        quantity: number;
      }>(
        `SELECT s.item_id, i.name AS item_name, s.quantity
         FROM item_stock s JOIN items i ON i.id = s.item_id
         WHERE s.location_id = ? AND s.quantity > 0
           AND i.tracking_mode = 'DISCRETE' AND i.is_active = 1 AND i.is_unlimited = 0
         ORDER BY s.quantity DESC, i.name COLLATE NOCASE ASC;`,
        [locationId],
      );
      return rows.map((r) => ({
        itemId: r.item_id,
        name: r.item_name,
        quantity: Number(r.quantity),
      }));
    }

    /**
     * The batch-level breakdown of an item's stock (spec §4 perishables, Phase 28): one row
     * per `(location, batch)` actually holding units, FEFO-ordered within each location
     * (soonest expiry first, the untracked remainder last). Feeds the per-location batch
     * sub-breakdown on the item detail. A non-perishable item yields one untracked row per
     * placement (the default batch), so the UI can collapse it to the Phase-25 view.
     */
    async listItemBatches(itemId: string): Promise<ItemBatchPlacement[]> {
      const rows = await this.driver.query<{
        location_id: string;
        location_name: string;
        batch_key: string;
        batch_number: string | null;
        lot_number: string | null;
        expiry_date: number | null;
        quantity: number;
      }>(
        `SELECT s.location_id, l.name AS location_name, s.batch_key, s.batch_number,
                s.lot_number, s.expiry_date, s.quantity
         FROM stock_batches s JOIN locations l ON l.id = s.location_id
         WHERE s.item_id = ? AND s.quantity > 0
         ORDER BY l.name COLLATE NOCASE ASC,
                  CASE WHEN s.expiry_date IS NULL THEN 1 ELSE 0 END ASC, s.expiry_date ASC, s.batch_key ASC;`,
        [itemId],
      );
      return rows.map((r) => ({
        locationId: r.location_id,
        locationName: r.location_name,
        batchKey: r.batch_key,
        batchNumber: r.batch_number,
        lotNumber: r.lot_number,
        expiryDate: r.expiry_date,
        quantity: Number(r.quantity),
      }));
    }

    /**
     * The DISCRETE batches physically sitting *at* a location (spec §4.4 batch-aware cycle
     * count, Phase 28), FEFO-ordered. Like {@link listStockAtLocation} but resolved to the
     * `stock_batches` grain, so the auditor counts each lot in the drawer one at a time.
     */
    async listStockBatchesAtLocation(locationId: string): Promise<LocationBatchLine[]> {
      const rows = await this.driver.query<{
        item_id: string;
        item_name: string;
        batch_key: string;
        batch_number: string | null;
        lot_number: string | null;
        expiry_date: number | null;
        quantity: number;
      }>(
        `SELECT s.item_id, i.name AS item_name, s.batch_key, s.batch_number, s.lot_number,
                s.expiry_date, s.quantity
         FROM stock_batches s JOIN items i ON i.id = s.item_id
         WHERE s.location_id = ? AND s.quantity > 0
           AND i.tracking_mode = 'DISCRETE' AND i.is_active = 1 AND i.is_unlimited = 0
         ORDER BY i.name COLLATE NOCASE ASC,
                  CASE WHEN s.expiry_date IS NULL THEN 1 ELSE 0 END ASC, s.expiry_date ASC, s.batch_key ASC;`,
        [locationId],
      );
      return rows.map((r) => ({
        itemId: r.item_id,
        name: r.item_name,
        batchKey: r.batch_key,
        batchNumber: r.batch_number,
        lotNumber: r.lot_number,
        expiryDate: r.expiry_date,
        quantity: Number(r.quantity),
      }));
    }

    /**
     * The SERIALISED instances physically sitting *at* a location — the §4.4 presence audit
     * sheet, in one query (issue #561).
     *
     * The audit used to be assembled caller-side by paging `list({ locationId })` 200 rows at a
     * time and keeping the SERIALISED rows, which made a bulk-storage location's audit cost the
     * whole item set: every row carried its thumbnail out of the worker, the non-serialised ones
     * were thrown away in JS, and the paging was by `OFFSET`, so each successive page cost more
     * than the last. Filtering in SQL reads only the rows the sheet renders, and only the three
     * columns it shows. The cap that walk removed (an audit must never under-count) stays
     * removed: there is no `LIMIT` here.
     *
     * Ordered by name then serial number, so two instances of the same item are counted in a
     * predictable order and the sheet is stable across reloads. That deliberately drops the
     * favourites-first lead the general item list sorts by: a presence audit is walked shelf
     * order, and floating the favourites to the top of it only makes the sheet harder to follow
     * against what is actually in front of the auditor.
     */
    async listSerialisedAtLocation(locationId: string): Promise<LocationSerialisedLine[]> {
      const rows = await this.driver.query<{ id: string; name: string; serial_no: number | null }>(
        `SELECT id, name, serial_no FROM items
         WHERE location_id = ? AND tracking_mode = 'SERIALISED' AND is_active = 1
         ORDER BY name COLLATE NOCASE ASC, serial_no ASC, id ASC;`,
        [locationId],
      );
      return rows.map((r) => ({
        itemId: r.id,
        name: r.name,
        serialNo: r.serial_no === null ? null : Number(r.serial_no),
      }));
    }

    /**
     * Transfer part (or all) of a DISCRETE item's stock from one location to another
     * (spec §4 per-location ledger, Phase 25). The amount is clamped to what the source
     * holds by the pure {@link planTransfer}; the item's grand total is unchanged (the
     * units merely move), so `items.quantity` (the derived projection) is untouched while
     * the two placements shift. Logged as a `MOVED` ledger entry. Write-gated.
     */
    async transferStock(
      itemId: string,
      fromLocationId: string,
      toLocationId: string,
      quantity: number,
      batchKey?: string,
    ): Promise<Item> {
      this.assertPermission('stock:write');
      this.assertWritable();
      const existing = await this.require(itemId);
      if (existing.trackingMode !== 'DISCRETE') {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          `Only DISCRETE items can be split across locations (this is ${existing.trackingMode}).`,
        );
      }
      if (fromLocationId === toLocationId) {
        throw new DbError('SQLITE_CONSTRAINT', 'Choose a different destination location.');
      }
      const locs = await this.driver.query<{ id: string; name: string }>(
        'SELECT id, name FROM locations WHERE id IN (?, ?);',
        [fromLocationId, toLocationId],
      );
      const names = new Map(locs.map((l) => [l.id, l.name]));
      if (!names.has(toLocationId)) {
        throw new DbError('SQLITE_CONSTRAINT_FOREIGNKEY', `Location "${toLocationId}" does not exist.`);
      }

      // Read the source placement's batch composition so the move preserves each lot's identity
      // at the destination (Phase 28). When the caller picks a *specific* lot (Phase 29), only
      // that lot moves and the amount is clamped to its own quantity; otherwise the move draws
      // FEFO across the placement (the soonest-expiring lots first).
      const srcBatches = await readPlacementBatches(this.driver, itemId, fromLocationId);
      const selectedKey = batchKey !== undefined && !isDefaultBatch(batchKey) ? batchKey : undefined;
      const available = selectedKey
        ? (srcBatches.find((b) => b.batchKey === selectedKey)?.quantity ?? 0)
        : srcBatches.reduce((sum, b) => sum + b.quantity, 0);
      const plan = planTransfer(available, quantity);
      if (!plan.ok) {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          selectedKey
            ? `Not enough of the chosen lot to transfer: ${available} available.`
            : `Not enough stock at the source location to transfer: ${available} available.`,
        );
      }

      // Each moved slice is recreated at the destination under its own identity, so a tracked
      // lot keeps its batch/expiry across drawers.
      const consumption = selectedKey
        ? planBatchSelection(srcBatches, selectedKey, plan.quantity)
        : planBatchConsumption(srcBatches, plan.quantity);
      const byKey = new Map(srcBatches.map((b) => [b.batchKey, b]));
      const fromName = names.get(fromLocationId) ?? 'another location';
      const toName = names.get(toLocationId) ?? 'another location';
      await runStockDraw(this.driver, [
        ...consumeBatchStatements(itemId, fromLocationId, consumption),
        ...consumption.consumed.map((c) => {
          const b = byKey.get(c.batchKey)!;
          return addBatchStatement(
            itemId,
            toLocationId,
            { batchNumber: b.batchNumber, lotNumber: b.lotNumber, expiryDate: b.expiryDate },
            c.amount,
          );
        }),
        historyStatement(itemId, 'MOVED', this.actorId(), {
          note: `Transferred ${plan.quantity} from "${fromName}" to "${toName}".`,
          metadata: { fromLocationId, toLocationId, quantity: plan.quantity, batchKey: selectedKey ?? null },
        }),
      ]);
      return (await this.getById(itemId))!;
    }

    /**
     * Adjust the quantity of a DISCRETE item by a signed delta, logging the change.
     * SERIALISED items are fixed at 1; gauge items use `adjustGauge`.
     */
    async adjustQuantity(id: string, delta: number, note?: string): Promise<Item> {
      this.assertPermission('stock:write');
      this.assertWritable();
      const existing = await this.require(id);
      if (existing.trackingMode !== 'DISCRETE') {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          `Quantity adjustment applies only to DISCRETE items (this is ${existing.trackingMode}).`,
        );
      }
      if (!Number.isInteger(delta)) {
        throw new DbError('SQLITE_CONSTRAINT', 'Quantity delta must be a whole number.');
      }
      const next = existing.quantity + delta;
      if (next < 0) {
        throw new DbError('SQLITE_CONSTRAINT', 'Quantity cannot fall below zero.');
      }

      // The adjustment lands on the item's primary (home) location in the per-location
      // ledger; a positive delta grows the untracked default batch, a negative one is drawn
      // down first-expiry-first-out (Phase 28); `items.quantity` follows via the recompute
      // triggers. Splitting stock across locations is done with `transferStock`.
      const stockStatements = await placementDeltaStatements(this.driver, id, existing.locationId, delta);
      // A decrement is planned from a read taken before this transaction, so an overlapping
      // decrement (a double-tapped stepper, another device) can leave this one short; the
      // drawdown seam turns that lost race into validation rather than a raw CHECK (#302). An
      // increment can never trip the floor, so it passes through untouched either way.
      await runStockDraw(this.driver, [
        ...stockStatements,
        historyStatement(id, 'QUANTITY_CHANGE', this.actorId(), {
          quantityDelta: delta,
          note: note ?? `Quantity ${delta >= 0 ? '+' : ''}${delta} (now ${next}).`,
        }),
      ]);
      return (await this.getById(id))!;
    }

    /**
     * Sell `quantity` units of a DISCRETE item, drawing them permanently out of stock and
     * logging a `SOLD` ledger entry that carries the realised sale price (`net_value_delta` =
     * proceeds) plus a cost snapshot in metadata — the raw material for the sales & margin
     * report. The units draw down the chosen placement/lot (or FEFO across the placement),
     * exactly like a checkout, but never return. Write-gated.
     */
    async sell(input: SellItemInput): Promise<Item> {
      this.assertPermission('stock:write');
      this.assertWritable();
      const draw = await this.resolveOutboundDraw(
        input.itemId,
        input.quantity,
        input.fromLocationId,
        input.fromBatchKey,
      );

      const unitSalePrice = input.unitSalePrice ?? 0;
      if (!Number.isFinite(unitSalePrice) || unitSalePrice < 0) {
        throw new DbError('SQLITE_CONSTRAINT', 'Sale price cannot be negative.');
      }
      // Quantised to the base currency's minor unit, not a flat 2dp (issue #292): 3 × ¥100.5
      // books as ¥302, because half a yen is not an amount that can be paid or displayed.
      const saleTotal = roundMoney(unitSalePrice * draw.quantity, this.moneyDecimals());
      const counterparty = input.counterparty?.trim() || null;
      const note = input.note?.trim() || `Sold ${draw.quantity}${counterparty ? ` to ${counterparty}` : ''}.`;

      await runStockDraw(this.driver, [
        ...draw.stockStatements,
        historyStatement(input.itemId, 'SOLD', this.actorId(), {
          quantityDelta: -draw.quantity,
          netValueDelta: saleTotal,
          note,
          metadata: {
            quantity: draw.quantity,
            unitSalePrice,
            saleTotal,
            unitCostAtSale: draw.unitCostAtSale,
            counterparty,
            fromLocationId: draw.fromLocationId,
            fromBatchKey: draw.fromBatchKey,
          },
        }),
      ]);
      return (await this.getById(input.itemId))!;
    }

    /**
     * Write off `quantity` units of a DISCRETE item — lost, damaged, expired or binned — drawing
     * them permanently out of stock with no proceeds. Logs a `WRITTEN_OFF` ledger entry with an
     * optional reason and a cost snapshot (→ the sales report's write-off total). Write-gated.
     */
    async writeOff(input: WriteOffItemInput): Promise<Item> {
      this.assertPermission('stock:write');
      this.assertWritable();
      const draw = await this.resolveOutboundDraw(
        input.itemId,
        input.quantity,
        input.fromLocationId,
        input.fromBatchKey,
      );

      const reason = input.reason?.trim() || null;
      const note = input.note?.trim() || `Wrote off ${draw.quantity}${reason ? ` (${reason})` : ''}.`;

      await runStockDraw(this.driver, [
        ...draw.stockStatements,
        historyStatement(input.itemId, 'WRITTEN_OFF', this.actorId(), {
          quantityDelta: -draw.quantity,
          note,
          metadata: {
            quantity: draw.quantity,
            unitCostAtSale: draw.unitCostAtSale,
            reason,
            fromLocationId: draw.fromLocationId,
            fromBatchKey: draw.fromBatchKey,
          },
        }),
      ]);
      return (await this.getById(input.itemId))!;
    }

    /**
     * Resolve and validate a permanent outbound draw (sale / write-off): confirm the item is a
     * finite DISCRETE quantity, resolve the source placement/lot (defaulting to the primary
     * location and the FEFO draw), validate on-hand availability, and build the decrement
     * statements plus the effective-unit-cost snapshot. Shared by {@link sell}/{@link writeOff}
     * so the guards and the FEFO/lot draw never drift between them.
     */
    private async resolveOutboundDraw(
      itemId: string,
      requestedQty: number | undefined,
      fromLocationIdInput: string | undefined,
      fromBatchKeyInput: string | undefined,
    ): Promise<OutboundDraw> {
      // The supplier price is read through the shared {@link preferredSupplierCostSql} seam, not a
      // subquery of its own (issue #687). `supplier_parts.currency` is the only currency-tagged
      // source in this chain — `items` has no currency column — and itemGubbins holds no exchange
      // rates, so an unguarded lookup books a ¥9,800 part as 9,800 of the base currency. That
      // number then lands in the append-only `item_history` ledger as the sale's cost-of-goods,
      // where no later fix can correct it; declining the price instead leaves the sale uncosted,
      // which the sales report already reports honestly as `unitsWithoutCost`.
      const item = await this.driver.queryOne<{
        tracking_mode: string;
        location_id: string;
        is_unlimited: number;
        unit_cost: number | null;
        preferred_unit_cost: number | null;
      }>(
        `SELECT i.tracking_mode, i.location_id, i.is_unlimited, i.unit_cost,
                ${preferredSupplierCostSql('i.id', this.baseCurrency())} AS preferred_unit_cost
         FROM items i WHERE i.id = ?;`,
        [itemId],
      );
      if (!item) {
        throw new DbError('SQLITE_CONSTRAINT', `Item "${itemId}" does not exist.`);
      }
      if (item.tracking_mode !== 'DISCRETE') {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          `Only DISCRETE items can be sold or written off (this is ${item.tracking_mode}). ` +
            'Retire a serialised asset by removing it from inventory instead.',
        );
      }
      if (item.is_unlimited === 1) {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          'Unlimited-supply items are an infinite source, not a countable stock to sell or write off.',
        );
      }

      const quantity = requestedQty ?? 1;
      if (!Number.isInteger(quantity) || quantity <= 0) {
        throw new DbError('SQLITE_CONSTRAINT', 'Quantity must be a positive whole number.');
      }

      const fromLocationId = fromLocationIdInput || item.location_id;
      const fromBatchKey = fromBatchKeyInput !== undefined ? fromBatchKeyInput : null;

      // Validate against — and later draw down — the chosen lot's own quantity, or the whole
      // placement's on-hand for the FEFO draw (mirrors CheckoutRepository.checkout).
      if (fromBatchKey !== null) {
        const lot = await this.driver.queryOne<{ quantity: number }>(
          'SELECT quantity FROM stock_batches WHERE id = ?;',
          [stockBatchRowId(itemId, fromLocationId, fromBatchKey)],
        );
        const available = Number(lot?.quantity ?? 0);
        if (available < quantity) {
          throw new DbError(
            'SQLITE_CONSTRAINT',
            `Not enough of the chosen lot: ${available} on hand, ${quantity} requested.`,
          );
        }
      } else {
        const placement = await this.driver.queryOne<{ quantity: number }>(
          'SELECT quantity FROM item_stock WHERE id = ?;',
          [stockRowId(itemId, fromLocationId)],
        );
        const available = Number(placement?.quantity ?? 0);
        if (available < quantity) {
          throw new DbError(
            'SQLITE_CONSTRAINT',
            `Not enough stock at the chosen location: ${available} on hand, ${quantity} requested.`,
          );
        }
      }

      const stockStatements =
        fromBatchKey !== null
          ? consumeBatchStatements(
              itemId,
              fromLocationId,
              planBatchSelection(
                await readPlacementBatches(this.driver, itemId, fromLocationId),
                fromBatchKey,
                quantity,
              ),
            )
          : await placementDeltaStatements(this.driver, itemId, fromLocationId, -quantity);

      // `item.unit_cost` / `preferred_unit_cost` are raw micro-unit columns (issue #286); the
      // resolved cost is converted to major units so the `unitCostAtSale` written into the ledger
      // metadata — which the sales/margin report reads back as a major-unit figure — is on the
      // same scale as the sale price beside it.
      const unitCostAtSale = fromStoredMoney(
        effectiveUnitCost(
          { unitCost: item.unit_cost },
          item.preferred_unit_cost === null
            ? []
            : [{ unitCost: item.preferred_unit_cost, isPreferred: true }],
        ),
      );

      return { quantity, fromLocationId, fromBatchKey, stockStatements, unitCostAtSale };
    }
  };
}
