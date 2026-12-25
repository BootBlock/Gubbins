/**
 * PurchaseOrderRepository (spec §4 procurement; Inventory-depth Phase 62).
 *
 * Owns the supplier-keyed Purchase Order document and its lines. A line receives into the
 * **existing** per-location / per-batch stock machinery (Phase 25 / Phase 28) via the shared
 * receipt seam — {@link receiveLine} mirrors `ProjectRepository.receiveLine` and reuses the
 * same statement builders (`planPoReceipt` → `planReceipt`, `addStockStatement` /
 * `addBatchStatement`, `historyStatement`), so there is never a second stock-mutation path.
 *
 * The PO `status` is **derived, not stored** for an active order: DRAFT and CANCELLED are the
 * only user-set authoritative states; ORDERED / PARTIAL / RECEIVED are recomputed from the
 * lines' receipt totals via {@link derivePoStatus}. The repository persists a snapshot of the
 * derived value (so a peer on a stale schema still reads a sensible status) but every read
 * recomputes it, and {@link onOrderQtyForItem} is a derived projection like the Phase-20
 * In-Transit one — never a stored counter. That snapshot is written *inside* the same transaction
 * as the receipt it follows from (issue #298), so a failure can never leave a fully-received order
 * still reading ORDERED.
 *
 * The supplier is a first-class row (issue #384): the header carries `supplier_id`, and every
 * read joins `suppliers` to project the canonical name, so a consumer still reads
 * `supplierName` without knowing the join exists. Writes name their supplier through a
 * {@link SupplierRef} resolved by {@link SupplierRepository.resolveRef}. The reference is
 * nullable, ON DELETE SET NULL — tidying a supplier list can never drop spend history; the
 * order survives and simply reads as an unknown supplier.
 *
 * All SQL lives over the injected driver (§2.1.1). Creation grows storage and is Hard-Stop
 * gated; deletes (which free space) are not and record a tombstone in the same transaction so
 * the deletion syncs (§7.2).
 */
import { isCurrencyMismatch, toStoredMoney } from '@/lib/money';
import { batchKeyOf, type BatchIdentity } from '@/features/inventory/batches';
import { SQL_NOW_MS } from '../migrations/migration';
import { planPoReceipt, planPoReturn, type PoReceiptPlan } from '@/features/purchasing/po-receipt';
import { receiptLandingFor, recordOnlyReceiptReason } from '@/features/projects/receipts';
import { derivePoStatus, type PoStatusLine } from '@/features/purchasing/po-status';
import { type ReorderPlanGroup } from '@/features/purchasing/reorder-plan';
import { DbError } from '../errors';
import { type TrackingMode } from './constants';
import { BaseRepository, collaboratorOptions, type RepositoryOptions } from './base';
import { historyStatement } from './item/history';
import { rowToPurchaseOrder, rowToPurchaseOrderLine } from './mappers';
import { addStockStatement, stockRowId } from './stock';
import {
  PO_RECEIPT_RACE_MESSAGE,
  receivedQtyDeltaStatement as guardedReceivedQtyWrite,
  runReceiptWrite,
} from './receipt-guard';
import { addBatchStatement, placementDeltaStatements, runStockDraw } from './stock-batches';
import { SupplierRepository } from './SupplierRepository';
import { tombstoneStatement } from './tombstone';
import type { IDatabaseDriver, SqlStatement, SqlValue } from '../rpc/driver';
import type { Page, PageParams } from './types';
import type {
  CreatePurchaseOrderInput,
  CreatePurchaseOrderLineInput,
  PurchaseOrder,
  PurchaseOrderCountFilter,
  PurchaseOrderLine,
  PurchaseOrderLineReceipt,
  PurchaseOrderLineRow,
  PurchaseOrderRow,
  PurchaseOrderStatus,
  PurchaseOrderWithLines,
  UpdatePurchaseOrderInput,
  UpdatePurchaseOrderLineInput,
} from './types';

/**
 * The single definition of an "on order" line: an outstanding (partly- or un-received) line
 * on a PO whose effective status is ORDERED or PARTIAL (past DRAFT, not CANCELLED). Both the
 * scalar {@link onOrderQtyForItemSql} and the batch
 * {@link PurchaseOrderRepository.onOrderQtyForItems} read build on this one predicate so the
 * figure can never diverge between them.
 */
const ON_ORDER_LINE_PREDICATE = `l.ordered_qty > l.received_qty AND po.status NOT IN ('DRAFT', 'CANCELLED')`;

/**
 * Every purchase-order header read goes through this projection: the order's own columns plus
 * the canonical `suppliers.name` as `supplier_name`, which {@link rowToPurchaseOrder} surfaces
 * as the DTO's read-only `supplierName`. Defined once so no read can forget the join and hand
 * back an order with no supplier on it.
 */
const PURCHASE_ORDER_SELECT = `SELECT po.*, s.name AS supplier_name
                                 FROM purchase_orders po
                                 LEFT JOIN suppliers s ON s.id = po.supplier_id`;

/**
 * Correlated scalar subquery yielding the quantity of an item still **on order** — the sum of
 * outstanding `(ordered_qty − received_qty)` over its lines whose PO's effective status is
 * ORDERED or PARTIAL (past DRAFT, not CANCELLED, not fully received). This is the SQL form of
 * {@link PurchaseOrderRepository.onOrderQtyForItem}, shared so the reorder-shortfall query can
 * net already-incoming stock off what it suggests ordering without duplicating the definition.
 *
 * Pass a bound `'?'` (and bind the item id) for a standalone lookup, or an outer column
 * expression like `'i.id'` to correlate against an enclosing `items` row.
 */
export function onOrderQtyForItemSql(itemIdExpr: string): string {
  return `(SELECT COALESCE(SUM(l.ordered_qty - l.received_qty), 0)
             FROM purchase_order_lines l
             JOIN purchase_orders po ON po.id = l.po_id
            WHERE l.item_id = ${itemIdExpr}
              AND ${ON_ORDER_LINE_PREDICATE})`;
}

/**
 * The `WHERE` predicate for a purchase order that is still **open** — effective status neither
 * RECEIVED nor CANCELLED — over an enclosing `purchase_orders po` (issue #573).
 *
 * This is {@link derivePoStatus} expressed in SQL, and therefore the one derivation in the
 * codebase that exists twice: a status the database can filter on is not stored, and counting
 * open orders in JavaScript means first reading every order, which is the capped-page bug the
 * predicate exists to fix. The two are held together by
 * `PurchaseOrderRepository.open-count-parity.test.ts`, which drives both over the same orders.
 * It is exported so `query-row-shape.test.ts` can resolve the span and prepare the statement that
 * embeds it — nothing outside this module should use it.
 *
 * Read it the way `derivePoStatus` reads: CANCELLED is authoritative and never open; DRAFT is
 * authoritative and always open; otherwise the order is RECEIVED (so not open) exactly when
 * something has been received and the receipts cover everything ordered. The `MAX`/`MIN` clamps
 * mirror the guards in `derivePoStatus` so a malformed snapshot is read the same way by both.
 */
export const OPEN_PURCHASE_ORDER_WHERE = `po.status <> 'CANCELLED'
       AND (
         po.status = 'DRAFT'
         OR NOT EXISTS (
           -- The projected column is an aggregate so this reads as an aggregate query with a
           -- single implicit group; HAVING then keeps that one row only for a received order,
           -- and EXISTS is false for every other. (A plain 'SELECT 1' here is rejected by
           -- SQLite as a HAVING clause on a non-aggregate query.)
           SELECT SUM(MIN(MAX(l.received_qty, 0), MAX(l.ordered_qty, 0)))
             FROM purchase_order_lines l
            WHERE l.po_id = po.id
           HAVING SUM(MIN(MAX(l.received_qty, 0), MAX(l.ordered_qty, 0))) > 0
              AND SUM(MIN(MAX(l.received_qty, 0), MAX(l.ordered_qty, 0))) >= SUM(MAX(l.ordered_qty, 0))
         )
       )`;

/** Trim a string field; an all-whitespace value becomes null (a genuinely absent field). */
function cleanText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Validate a nullable non-negative cost (the CHECK also enforces ≥ 0), returned in integer
 * micro-units — the on-disk money scale (issue #286).
 */
function cleanCost(value: number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  if (!Number.isFinite(value) || value < 0) {
    throw new DbError('SQLITE_CONSTRAINT', 'A unit cost must be a non-negative number.');
  }
  return toStoredMoney(value);
}

/** Validate a required positive whole ordered quantity (the CHECK also enforces > 0). */
function cleanOrderedQty(value: number): number {
  if (!Number.isInteger(value) || value <= 0) {
    throw new DbError('SQLITE_CONSTRAINT', 'An ordered quantity must be a positive whole number.');
  }
  return value;
}

/**
 * The {@link guardedReceivedQtyWrite} compare-and-swap, bound to the purchase-order line table.
 * `delta` is signed: a receipt adds, a return subtracts.
 */
function receivedQtyDeltaStatement(lineId: string, expectedQty: number, delta: number): SqlStatement {
  return guardedReceivedQtyWrite('purchase_order_lines', lineId, expectedQty, delta);
}

export class PurchaseOrderRepository extends BaseRepository {
  private readonly suppliers: SupplierRepository;

  constructor(driver: IDatabaseDriver, options: RepositoryOptions = {}) {
    super(driver, options);
    this.suppliers = new SupplierRepository(driver, collaboratorOptions(options));
  }

  // --- purchase orders ---------------------------------------------------------

  async getById(id: string): Promise<PurchaseOrder | undefined> {
    const row = await this.driver.queryOne<PurchaseOrderRow>(`${PURCHASE_ORDER_SELECT} WHERE po.id = ?;`, [
      id,
    ]);
    return row ? rowToPurchaseOrder(row) : undefined;
  }

  /** Every purchase order, newest first, with its effective (derived) status for the list. */
  async list(params: PageParams = {}): Promise<Page<PurchaseOrderWithLines>> {
    const { limit, offset } = this.resolvePage(params);
    const rows = await this.driver.query<PurchaseOrderRow>(
      `${PURCHASE_ORDER_SELECT} ORDER BY po.created_at DESC, po.id ASC LIMIT ? OFFSET ?;`,
      [limit, offset],
    );
    const withLines = await Promise.all(rows.map((row) => this.attachLines(row)));
    return this.toPage(withLines, limit, offset);
  }

  /**
   * How many purchase orders exist — the denominator behind the Orders tab's pagination
   * (issue #149), and the Dashboard tile's figure (issue #573). Orders accumulate for as long as
   * the inventory is used, so both page or count server-side rather than showing a capped read as
   * if it were the lot.
   *
   * `{ open: true }` narrows to the orders still outstanding. That is the *effective* status,
   * which is derived from the lines' receipt totals rather than stored, so the predicate is
   * {@link OPEN_PURCHASE_ORDER_WHERE} restating `derivePoStatus` in SQL — the one place in the
   * codebase where the derivation exists twice. `PurchaseOrderRepository.open-count-parity.test.ts`
   * drives both sides over the same orders and fails when they disagree.
   */
  async count(filter: PurchaseOrderCountFilter = {}): Promise<number> {
    // Two whole statements rather than one with an interpolated WHERE: every span here is a
    // module constant, so `query-row-shape.test.ts` can prepare both against the real schema.
    const row = filter.open
      ? await this.driver.queryOne<{ n: number }>(
          `SELECT COUNT(*) AS n FROM purchase_orders po WHERE ${OPEN_PURCHASE_ORDER_WHERE};`,
        )
      : await this.driver.queryOne<{ n: number }>('SELECT COUNT(*) AS n FROM purchase_orders;');
    return Number(row?.n ?? 0);
  }

  /** A purchase order with its lines and effective status, or undefined. */
  async getWithLines(id: string): Promise<PurchaseOrderWithLines | undefined> {
    const row = await this.driver.queryOne<PurchaseOrderRow>(`${PURCHASE_ORDER_SELECT} WHERE po.id = ?;`, [
      id,
    ]);
    return row ? this.attachLines(row) : undefined;
  }

  /**
   * Raise a new DRAFT purchase order.
   *
   * `currency` distinguishes **omitted** from **explicitly null**: an omitted code defaults to
   * the supplier's own `suppliers.currency`, which is the one place the intended denomination is
   * already recorded, while `null` means the caller has decided the order is in the base currency
   * and is not overridden (issue #569). The create dialog always sends a code or an explicit
   * `null`, so a user's blank field still means base; the automated callers — the reorder plan
   * and the purchase-list import — omit the key whenever they have no denomination of their own
   * to state, and inherit the supplier's.
   */
  async create(input: CreatePurchaseOrderInput): Promise<PurchaseOrder> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    // Clean the plain fields BEFORE resolving the supplier — resolving can mint a supplier row
    // outside this write, so a later rejection would strand it in the dictionary.
    const reference = cleanText(input.reference);
    // A typed name folds onto the existing supplier (or mints one); an id is verified. The
    // order stores only the id, so a later rename carries through to its history.
    const supplierId = await this.suppliers.resolveRef(input.supplier);
    const currency =
      input.currency === undefined ? await this.supplierCurrency(supplierId) : cleanText(input.currency);
    const id = crypto.randomUUID();
    await this.driver.execute(
      `INSERT INTO purchase_orders (id, supplier_id, reference, currency)
       VALUES (?, ?, ?, ?);`,
      [id, supplierId, reference, currency],
    );
    return (await this.getById(id))!;
  }

  async update(id: string, input: UpdatePurchaseOrderInput): Promise<PurchaseOrder> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    await this.require(id);
    const sets: string[] = [];
    const params: SqlValue[] = [];
    // Re-pointing the order at another supplier moves the id; it never edits a name in place —
    // renaming is the supplier's own operation and applies everywhere at once.
    if (input.supplier !== undefined) {
      sets.push('supplier_id = ?');
      params.push(await this.suppliers.resolveRef(input.supplier));
    }
    if (input.reference !== undefined) {
      sets.push('reference = ?');
      params.push(cleanText(input.reference));
    }
    if (input.currency !== undefined) {
      sets.push('currency = ?');
      params.push(cleanText(input.currency));
    }
    if (sets.length > 0) {
      params.push(id);
      await this.driver.execute(`UPDATE purchase_orders SET ${sets.join(', ')} WHERE id = ?;`, params);
    }
    return (await this.getById(id))!;
  }

  /**
   * Set a PO's user-authoritative status. Only DRAFT / ORDERED / CANCELLED are settable here:
   * moving DRAFT → ORDERED stamps `ordered_at`; PARTIAL / RECEIVED are *derived* from receipts
   * (see {@link receiveLine} / {@link derivePoStatus}) and are never set by hand. Setting
   * ORDERED on an order that already has receipts immediately re-derives to PARTIAL / RECEIVED.
   */
  async setStatus(id: string, status: 'DRAFT' | 'ORDERED' | 'CANCELLED'): Promise<PurchaseOrder> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    await this.require(id);

    if (status === 'ORDERED') {
      // Persist the snapshot the lines actually imply (a part-received order surfaces as
      // PARTIAL/RECEIVED), and stamp ordered_at on the first transition out of DRAFT.
      const lines = await this.readLineProgress(id);
      const effective = derivePoStatus('ORDERED', lines);
      await this.driver.execute(
        `UPDATE purchase_orders
            SET status = ?, ordered_at = COALESCE(ordered_at, ${SQL_NOW_MS})
          WHERE id = ?;`,
        [effective, id],
      );
    } else {
      await this.driver.execute('UPDATE purchase_orders SET status = ? WHERE id = ?;', [status, id]);
    }
    return (await this.getById(id))!;
  }

  /** Delete a PO (its lines cascade). Bypasses the Hard Stop; tombstoned for sync (§7.2). */
  async delete(id: string): Promise<void> {
    this.assertPermission('purchase-orders:delete');
    // Tombstone the lines too so a peer drops them rather than re-downloading orphans.
    const lineIds = await this.driver.query<{ id: string }>(
      'SELECT id FROM purchase_order_lines WHERE po_id = ?;',
      [id],
    );
    const statements: SqlStatement[] = [
      { sql: 'DELETE FROM purchase_orders WHERE id = ?;', params: [id] },
      tombstoneStatement('purchase_orders', id),
    ];
    for (const { id: lineId } of lineIds) {
      statements.push(tombstoneStatement('purchase_order_lines', lineId));
    }
    await this.driver.transaction(statements);
  }

  // --- purchase-order lines ----------------------------------------------------

  async getLine(lineId: string): Promise<PurchaseOrderLine | undefined> {
    const row = await this.driver.queryOne<PurchaseOrderLineRow>(
      'SELECT * FROM purchase_order_lines WHERE id = ?;',
      [lineId],
    );
    return row ? rowToPurchaseOrderLine(row) : undefined;
  }

  /** Every line on a PO, oldest first (the order they were added). */
  async listLines(poId: string): Promise<PurchaseOrderLine[]> {
    const rows = await this.driver.query<PurchaseOrderLineRow>(
      'SELECT * FROM purchase_order_lines WHERE po_id = ? ORDER BY created_at ASC, id ASC;',
      [poId],
    );
    return rows.map(rowToPurchaseOrderLine);
  }

  async addLine(poId: string, input: CreatePurchaseOrderLineInput): Promise<PurchaseOrderLine> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    await this.require(poId);
    const id = crypto.randomUUID();
    await this.driver.execute(
      `INSERT INTO purchase_order_lines
         (id, po_id, item_id, supplier_part_id, description, ordered_qty, unit_cost)
       VALUES (?, ?, ?, ?, ?, ?, ?);`,
      [
        id,
        poId,
        cleanText(input.itemId),
        cleanText(input.supplierPartId),
        cleanText(input.description),
        cleanOrderedQty(input.orderedQty),
        cleanCost(input.unitCost),
      ],
    );
    return (await this.getLine(id))!;
  }

  async updateLine(lineId: string, input: UpdatePurchaseOrderLineInput): Promise<PurchaseOrderLine> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    await this.requireLine(lineId);
    const sets: string[] = [];
    const params: SqlValue[] = [];
    if (input.itemId !== undefined) {
      sets.push('item_id = ?');
      params.push(cleanText(input.itemId));
    }
    if (input.supplierPartId !== undefined) {
      sets.push('supplier_part_id = ?');
      params.push(cleanText(input.supplierPartId));
    }
    if (input.description !== undefined) {
      sets.push('description = ?');
      params.push(cleanText(input.description));
    }
    if (input.orderedQty !== undefined) {
      sets.push('ordered_qty = ?');
      params.push(cleanOrderedQty(input.orderedQty));
    }
    if (input.unitCost !== undefined) {
      sets.push('unit_cost = ?');
      params.push(cleanCost(input.unitCost));
    }
    if (sets.length > 0) {
      params.push(lineId);
      await this.driver.execute(`UPDATE purchase_order_lines SET ${sets.join(', ')} WHERE id = ?;`, params);
    }
    return (await this.getLine(lineId))!;
  }

  /** Remove a line. Bypasses the Hard Stop; tombstoned for sync (§7.2). */
  async removeLine(lineId: string): Promise<void> {
    this.assertPermission('purchase-orders:write');
    await this.driver.transaction([
      { sql: 'DELETE FROM purchase_order_lines WHERE id = ?;', params: [lineId] },
      tombstoneStatement('purchase_order_lines', lineId),
    ]);
  }

  /**
   * Receive a PO line into active inventory, in whole or in instalments (§4 partial / split
   * receipts). Mirrors `ProjectRepository.receiveLine`: the accepted quantity (default: the
   * full outstanding remainder) is clamped by {@link planPoReceipt} and accumulated onto the
   * line's `received_qty`. For a matched DISCRETE item the received delta lands into the
   * per-location / per-batch ledger via the shared `addStockStatement` / `addBatchStatement`
   * builders and a `RECEIVED` history entry is logged — the same machinery BOM receipts use,
   * never a second path. The PO's persisted status snapshot is re-derived in the *same*
   * transaction, so the line, the stock and the status can never be left disagreeing.
   */
  async receiveLine(
    lineId: string,
    opts: { locationId?: string; quantity?: number; batch?: BatchIdentity } = {},
  ): Promise<PurchaseOrderLine> {
    this.assertPermission('purchase-orders:write');
    this.assertPermission('stock:write');
    this.assertWritable();
    const line = await this.requireLine(lineId);

    const { statements, plan } = await this.receiptStatements(line, opts, new Map());
    statements.push(await this.statusSnapshotStatement(line.poId, new Map([[lineId, plan.nextReceivedQty]])));

    await runReceiptWrite(() => this.driver.transaction(statements), PO_RECEIPT_RACE_MESSAGE);

    return (await this.getLine(lineId))!;
  }

  /**
   * Receive **several lines of one order in a single transaction** — the "the box arrived and
   * everything in it is here" case (issue #589), which used to be one round-trip through
   * {@link receiveLine} per line.
   *
   * This is not a loop over {@link receiveLine} wearing a different name: it builds every line's
   * statements through the same private {@link receiptStatements} builder those two share, then
   * commits the lot — the line writes, the stock, the ledger entries and one status snapshot —
   * as one atomic unit. A delivery therefore lands whole or not at all, rather than leaving an
   * order half-received because the eleventh line lost a race.
   *
   * Each entry carries its own quantity, destination and batch, so the caller may apply one
   * destination across the delivery or vary it per line; omitting a quantity receives that line's
   * whole outstanding remainder, exactly as {@link receiveLine} does. Lines are grouped by their
   * order for the status snapshot, so entries spanning two orders are still each derived correctly.
   */
  async receiveLines(receipts: readonly PurchaseOrderLineReceipt[]): Promise<PurchaseOrderLine[]> {
    this.assertPermission('purchase-orders:write');
    this.assertPermission('stock:write');
    this.assertWritable();
    if (receipts.length === 0) return [];

    // Two entries for one line would each be planned from the same pre-transaction read, so both
    // compare-and-swap writes would expect the *original* total and the second would trip the
    // guard's sentinel — rolling back a delivery the caller believed it had described correctly.
    // Refusing says so plainly instead; a caller wanting to receive twice into one line means one
    // entry with the two quantities added together.
    const seen = new Set<string>();
    for (const receipt of receipts) {
      if (seen.has(receipt.lineId)) {
        throw new DbError(
          'SQLITE_CONSTRAINT',
          'A delivery can name each order line only once. Combine the quantities into one entry.',
        );
      }
      seen.add(receipt.lineId);
    }

    const statements: SqlStatement[] = [];
    // The post-receipt total per line, per order, so one snapshot statement per order sees every
    // line this transaction moves — deriving it from a plain read would ignore its siblings.
    const nextByOrder = new Map<string, Map<string, number>>();
    // An item's on-hand quantity as it stands *after* the receipts already planned here. Two lines
    // of one order can name the same item (a split line, or the same part at two prices), and the
    // second entry's "now N" would otherwise repeat the first's figure.
    const runningItemQty = new Map<string, number>();
    const lineIds: string[] = [];

    for (const receipt of receipts) {
      const line = await this.requireLine(receipt.lineId);
      const built = await this.receiptStatements(line, receipt, runningItemQty);
      statements.push(...built.statements);
      lineIds.push(line.id);
      let forOrder = nextByOrder.get(line.poId);
      if (!forOrder) {
        forOrder = new Map<string, number>();
        nextByOrder.set(line.poId, forOrder);
      }
      forOrder.set(line.id, built.plan.nextReceivedQty);
    }

    for (const [poId, nextByLine] of nextByOrder) {
      statements.push(await this.statusSnapshotStatement(poId, nextByLine));
    }

    await runReceiptWrite(() => this.driver.transaction(statements), PO_RECEIPT_RACE_MESSAGE);

    const updated: PurchaseOrderLine[] = [];
    for (const id of lineIds) updated.push((await this.getLine(id))!);
    return updated;
  }

  /**
   * The statements one receipt instalment contributes, and the plan they were built from — the
   * single definition {@link receiveLine} and {@link receiveLines} both receive through, so a
   * delivery received line-by-line and the same delivery received in one go can never write
   * different things.
   *
   * `runningItemQty` carries an item's on-hand total forward across the instalments of one
   * transaction; pass an empty map for a lone receipt. It is read *and written*, so the caller's
   * map accumulates.
   *
   * The status snapshot is deliberately **not** included: it is per order rather than per line,
   * and a bulk receipt writes one for the whole delivery.
   */
  private async receiptStatements(
    line: PurchaseOrderLine,
    opts: { locationId?: string; quantity?: number; batch?: BatchIdentity },
    runningItemQty: Map<string, number>,
  ): Promise<{ statements: SqlStatement[]; plan: PoReceiptPlan }> {
    const plan = planPoReceipt(line.orderedQty, line.receivedQty, opts.quantity);

    // Receiving nothing (an already-complete line) touches no quantity at all, so it skips the
    // guarded write rather than racing over a value it is not changing; the status snapshot the
    // caller appends still gets its chance to catch up.
    const statements: SqlStatement[] =
      plan.receivedDelta > 0
        ? [receivedQtyDeltaStatement(line.id, line.receivedQty, plan.receivedDelta)]
        : [];

    if (line.itemId && plan.receivedDelta > 0) {
      const item = await this.driver.queryOne<{
        tracking_mode: TrackingMode;
        quantity: number;
        location_id: string;
      }>('SELECT tracking_mode, quantity, location_id FROM items WHERE id = ?;', [line.itemId]);
      const landing = item ? receiptLandingFor(item.tracking_mode) : null;
      if (item && landing === 'COUNT') {
        const qty = plan.receivedDelta;
        const nextQty = (runningItemQty.get(line.itemId) ?? item.quantity) + qty;
        runningItemQty.set(line.itemId, nextQty);
        // Received stock lands at the destination location in the per-location ledger
        // (Phase 25); when that differs from the item's primary location the item simply
        // becomes multi-location (the units are physically wherever they arrived).
        const targetLocation = opts.locationId ?? item.location_id;

        // A receipt may land into a specific batch/lot (Phase 28): the units arrive tagged
        // with their manufacturing batch and expiry, so they enter that `stock_batches` row.
        // With no batch given they fall into the placement's untracked default batch.
        const batchKey = opts.batch ? batchKeyOf(opts.batch) : '';
        const batchNote =
          batchKey !== '' ? ` [batch ${opts.batch!.batchNumber ?? opts.batch!.lotNumber ?? '—'}]` : '';
        statements.push(
          opts.batch
            ? addBatchStatement(line.itemId, targetLocation, opts.batch, qty)
            : addStockStatement(line.itemId, targetLocation, qty),
        );
        statements.push(
          historyStatement(line.itemId, 'RECEIVED', this.actorId(), {
            quantityDelta: qty,
            note: plan.fullyReceived
              ? `Received ${qty} from a purchase order (now ${nextQty})${batchNote}.`
              : `Received ${qty} of ${line.orderedQty} from a purchase order (now ${nextQty}; ${plan.outstandingQty} still arriving)${batchNote}.`,
            metadata: targetLocation !== item.location_id ? { toLocationId: targetLocation } : undefined,
          }),
        );
      } else if (item && landing === 'RECORD_ONLY') {
        // The delivery still happened, and the item is still the thing that arrived — so the
        // receipt is logged against it even though no stock can move (issue #608). Without this
        // the whole procurement flow ends in a silent no-op: the order flips to RECEIVED and the
        // item's Activity Log shows nothing at all to explain why its on-hand figure did not
        // change. The entry deliberately carries **no** `quantityDelta`, for the same reason
        // `setReservation` leaves it null (issue #652): the movement and valuation reports sum
        // that column without filtering on `action`, so a delta here would be counted as a real
        // arrival that never took place.
        const qty = plan.receivedDelta;
        statements.push(
          historyStatement(line.itemId, 'RECEIVED', this.actorId(), {
            note: `Received ${qty} of ${line.orderedQty} from a purchase order. No stock was added: ${recordOnlyReceiptReason(item.tracking_mode)}.`,
            metadata: {
              poId: line.poId,
              lineId: line.id,
              quantity: qty,
              trackingMode: item.tracking_mode,
            },
          }),
        );
      }
    }

    return { statements, plan };
  }

  /**
   * Return (refund) a received PO line back to the supplier — the inverse of {@link receiveLine}.
   * The amount (default: everything received so far) is clamped by {@link planPoReturn} and
   * subtracted from the line's `received_qty`, so the PO status re-derives back towards PARTIAL /
   * ORDERED. For a matched DISCRETE item the returned units are drawn out of the per-location
   * ledger (FEFO at the target location) via the shared `placementDeltaStatements` builder and a
   * `RETURNED_TO_SUPPLIER` history entry is logged — never a second stock-mutation path. Like a
   * receipt, the line write is guarded and the status snapshot re-derived in the same transaction.
   */
  async returnLine(
    lineId: string,
    opts: { locationId?: string; quantity?: number } = {},
  ): Promise<PurchaseOrderLine> {
    this.assertPermission('purchase-orders:write');
    this.assertPermission('stock:write');
    this.assertWritable();
    const line = await this.requireLine(lineId);

    const plan = planPoReturn(line.receivedQty, opts.quantity);
    if (plan.returnedDelta <= 0) {
      throw new DbError('SQLITE_CONSTRAINT', 'There is nothing received on this line to return.');
    }

    const statements: SqlStatement[] = [
      receivedQtyDeltaStatement(lineId, line.receivedQty, -plan.returnedDelta),
    ];

    if (line.itemId) {
      const item = await this.driver.queryOne<{ tracking_mode: TrackingMode; location_id: string }>(
        'SELECT tracking_mode, location_id FROM items WHERE id = ?;',
        [line.itemId],
      );
      const landing = item ? receiptLandingFor(item.tracking_mode) : null;
      if (item && landing === 'COUNT') {
        const qty = plan.returnedDelta;
        const targetLocation = opts.locationId ?? item.location_id;

        // The units must still be on hand at the target location to send them back; guard for a
        // clear error rather than letting the CHECK (quantity >= 0) abort the transaction.
        const placement = await this.driver.queryOne<{ quantity: number }>(
          'SELECT quantity FROM item_stock WHERE id = ?;',
          [stockRowId(line.itemId, targetLocation)],
        );
        const available = Number(placement?.quantity ?? 0);
        if (available < qty) {
          throw new DbError(
            'SQLITE_CONSTRAINT',
            `Not enough stock at the return location to send back: ${available} on hand, ${qty} to return.`,
          );
        }

        const supplierName = await this.supplierNameFor(line.poId);
        statements.push(...(await placementDeltaStatements(this.driver, line.itemId, targetLocation, -qty)));
        statements.push(
          historyStatement(line.itemId, 'RETURNED_TO_SUPPLIER', this.actorId(), {
            quantityDelta: -qty,
            note: `Returned ${qty} to ${supplierName ?? 'the supplier'} (PO refund).`,
            metadata: {
              poId: line.poId,
              lineId,
              supplierName,
              unitCost: line.unitCost,
              quantity: qty,
              fromLocationId: targetLocation,
            },
          }),
        );
      } else if (item && landing === 'RECORD_ONLY') {
        // The mirror of the record-only receipt above (issue #608): the refund reverses a
        // receipt that moved no stock, so it removes none either — but it is still logged, or
        // the item's Activity Log would keep a receipt it never shows being undone. No
        // `quantityDelta`, for the same reason as the receipt.
        const qty = plan.returnedDelta;
        const supplierName = await this.supplierNameFor(line.poId);
        statements.push(
          historyStatement(line.itemId, 'RETURNED_TO_SUPPLIER', this.actorId(), {
            note: `Returned ${qty} to ${supplierName ?? 'the supplier'} (PO refund). No stock was removed: ${recordOnlyReceiptReason(item.tracking_mode)}.`,
            metadata: {
              poId: line.poId,
              lineId,
              supplierName,
              unitCost: line.unitCost,
              quantity: qty,
              trackingMode: item.tracking_mode,
            },
          }),
        );
      }
    }

    statements.push(await this.statusSnapshotStatement(line.poId, new Map([[lineId, plan.nextReceivedQty]])));

    await runReceiptWrite(() => runStockDraw(this.driver, statements), PO_RECEIPT_RACE_MESSAGE);

    return (await this.getLine(lineId))!;
  }

  /**
   * The total quantity of one item still **on order** across every active PO (spec §4) — the
   * sum of the outstanding `(ordered_qty − received_qty)` over its lines whose PO's effective
   * status is ORDERED or PARTIAL (i.e. the PO is past DRAFT, not CANCELLED, and not fully
   * received). A *derived projection* like the Phase-20 In-Transit one — receiving a line,
   * cancelling the PO, deleting the line or the PO (FK cascade), and LWW sync all keep this
   * figure correct with no stored counter to drift.
   *
   * `status NOT IN ('DRAFT','CANCELLED')` is the persisted gate; the per-line
   * `ordered_qty > received_qty` filter excludes already-received lines so the figure is the
   * genuine still-incoming quantity (a fully-received PO contributes nothing).
   */
  async onOrderQtyForItem(itemId: string): Promise<number> {
    const row = await this.driver.queryOne<{ qty: number }>(`SELECT ${onOrderQtyForItemSql('?')} AS qty;`, [
      itemId,
    ]);
    return Number(row?.qty ?? 0);
  }

  /**
   * The still-**on-order** quantity for a *set* of items, resolved in a single round-trip —
   * the batch companion to {@link onOrderQtyForItem}, so a caller surfacing "N on order" across
   * a whole low-stock list (the dashboard widget) reads it once rather than N+1 times. Shares
   * the {@link ON_ORDER_LINE_PREDICATE} definition, so a batched figure always matches the
   * scalar one.
   *
   * Returns a `Map` keyed by item id, containing an entry **only** for items that actually have
   * stock on order (the `GROUP BY` drops items with no outstanding lines) — a caller reads a
   * missing key as 0. An empty input set skips the query and returns an empty map.
   */
  async onOrderQtyForItems(itemIds: readonly string[]): Promise<Map<string, number>> {
    const result = new Map<string, number>();
    if (itemIds.length === 0) return result;
    const placeholders = itemIds.map(() => '?').join(', ');
    const rows = await this.driver.query<{ item_id: string; qty: number }>(
      `SELECT l.item_id AS item_id, COALESCE(SUM(l.ordered_qty - l.received_qty), 0) AS qty
         FROM purchase_order_lines l
         JOIN purchase_orders po ON po.id = l.po_id
        WHERE l.item_id IN (${placeholders})
          AND ${ON_ORDER_LINE_PREDICATE}
        GROUP BY l.item_id;`,
      [...itemIds],
    );
    for (const r of rows) result.set(r.item_id, Number(r.qty));
    return result;
  }

  // --- reorder-plan bulk creation (Phase 65) -----------------------------------

  /**
   * Create one DRAFT purchase order per supplier group in the given reorder plan, adding one
   * line per item in the group. A group with a null `supplierId` is the **Unassigned** group —
   * items with no preferred supplier, which have nothing to key a PO on — and is skipped.
   *
   * This method composes the existing {@link create} + {@link addLine} path (no second
   * PO-creation path) so all the same validation, Hard-Stop gating, and tombstone
   * conventions apply. Returns the newly created POs with their lines.
   *
   * Status is left at DRAFT (`derivePoStatus` is authoritative — the caller must
   * explicitly set ORDERED when the orders have been sent).
   *
   * Each order is raised in the currency its group is quoted in, and a line whose quote is
   * denominated differently from the order is created **unpriced** rather than having a foreign
   * figure copied onto it as if it were the order's own currency (issue #569). itemGubbins holds no
   * exchange rates, so copying is the one thing that cannot be done; ordering the part is not.
   */
  async createDraftFromReorderPlan(groups: readonly ReorderPlanGroup[]): Promise<PurchaseOrderWithLines[]> {
    this.assertPermission('purchase-orders:write');
    this.assertWritable();
    const base = this.baseCurrency();
    const created: PurchaseOrderWithLines[] = [];

    for (const group of groups) {
      // The Unassigned group has no supplier to key a PO — skip it.
      if (group.supplierId === null) continue;
      if (group.lines.length === 0) continue;

      // The group already identifies its supplier, so pass the id straight through rather
      // than re-resolving a name that could fold onto a different row. A group quoted wholly in
      // one currency raises the order *in* that currency, so the costs copied below are true
      // under it. A mixed group has no single answer, and a group that prices nothing states no
      // denomination at all — both leave the currency to default from the supplier's own record,
      // and the per-line guard below sorts out which quotes may be copied.
      const statesCurrency = !group.hasMixedCurrency && group.lines.some((l) => l.unitCost !== null);
      const po = await this.create({
        supplier: { supplierId: group.supplierId },
        ...(statesCurrency ? { currency: group.currency } : {}),
      });

      for (const line of group.lines) {
        // A line's `unit_cost` is a bare number meaning the *order's* currency, so a quote in
        // another one cannot be copied across — the same refusal the manual line editor makes
        // (issue #569). The line is still ordered; it just arrives unpriced, for the user to
        // price in the order's own terms.
        const copyable = !isCurrencyMismatch(line.currency, po.currency, base);
        await this.addLine(po.id, {
          itemId: line.itemId,
          supplierPartId: line.supplierPartId ?? undefined,
          orderedQty: line.orderQty,
          unitCost: copyable ? (line.unitCost ?? undefined) : undefined,
        });
      }

      const withLines = await this.getWithLines(po.id);
      if (withLines) created.push(withLines);
    }

    return created;
  }

  // --- internals ---------------------------------------------------------------

  /**
   * A supplier's default currency (`suppliers.currency`), cleaned to `null` when blank or when
   * the supplier is gone — the fallback denomination {@link create} stamps on an order whose
   * caller named none.
   */
  private async supplierCurrency(supplierId: string): Promise<string | null> {
    const row = await this.driver.queryOne<{ currency: string | null }>(
      'SELECT currency FROM suppliers WHERE id = ?;',
      [supplierId],
    );
    return cleanText(row?.currency);
  }

  private async attachLines(row: PurchaseOrderRow): Promise<PurchaseOrderWithLines> {
    const lines = await this.listLines(row.id);
    const po = rowToPurchaseOrder(row);
    return {
      ...po,
      lines,
      effectiveStatus: derivePoStatus(po.status, lines),
    };
  }

  /** The supplier name on a PO header, for a return's ledger note; null if the PO is gone. */
  /** The order's supplier name, or null when it has none / the supplier has been deleted. */
  private async supplierNameFor(poId: string): Promise<string | null> {
    const row = await this.driver.queryOne<{ supplier_name: string | null }>(
      `SELECT s.name AS supplier_name
         FROM purchase_orders po
         LEFT JOIN suppliers s ON s.id = po.supplier_id
        WHERE po.id = ?;`,
      [poId],
    );
    return row ? row.supplier_name : null;
  }

  /** Read just the (id, orderedQty, receivedQty) of a PO's lines for status derivation. */
  private async readLineProgress(poId: string): Promise<(PoStatusLine & { id: string })[]> {
    const rows = await this.driver.query<{ id: string; ordered_qty: number; received_qty: number }>(
      'SELECT id, ordered_qty, received_qty FROM purchase_order_lines WHERE po_id = ?;',
      [poId],
    );
    return rows.map((r) => ({
      id: r.id,
      orderedQty: Number(r.ordered_qty),
      receivedQty: Number(r.received_qty),
    }));
  }

  /**
   * The statement that recomputes and persists a PO's status snapshot **inside the caller's own
   * transaction**, given the post-write `received_qty` of every line that transaction is changing
   * (issue #298; several lines at once since issue #589). Running the refresh afterwards as its own
   * call left a window in which a failure — or an interleaved edit — stranded a fully-received
   * order still reading ORDERED.
   *
   * The derivation itself stays in the pure {@link derivePoStatus} seam, applied to the PO's line
   * progress with the changing lines' about-to-be-committed totals substituted in, so the snapshot
   * matches what the transaction is committing. `derivePoStatus` is asked for the lines' verdict
   * alone (by naming a non-authoritative persisted status, as {@link setStatus} does); the WHERE
   * clause is what preserves the user-authoritative DRAFT / CANCELLED states, and `status <> ?`
   * keeps an unchanged snapshot a genuine no-op rather than a needless `updated_at` bump for sync
   * to carry.
   *
   * The *sibling* lines' totals still come from a read, so two receipts against two different lines
   * of one order can each write a snapshot that ignores the other's progress. That is the property
   * a snapshot has by construction, not a discrepancy: `effectiveStatus` is recomputed on every
   * read (see {@link attachLines}), and the on-order projection filters per line rather than on the
   * snapshot, so neither reads the stale value. What this fixes is the *line's own* progress being
   * missing from it, and the window in which nothing had written it at all.
   */
  private async statusSnapshotStatement(
    poId: string,
    receivedQtyByLineId: ReadonlyMap<string, number>,
  ): Promise<SqlStatement> {
    const progress = await this.readLineProgress(poId);
    const next: PurchaseOrderStatus = derivePoStatus(
      'ORDERED',
      progress.map((l) => {
        const receivedQty = receivedQtyByLineId.get(l.id);
        return receivedQty === undefined ? l : { ...l, receivedQty };
      }),
    );
    return {
      sql: `UPDATE purchase_orders SET status = ?
             WHERE id = ? AND status NOT IN ('DRAFT', 'CANCELLED') AND status <> ?;`,
      params: [next, poId, next],
    };
  }

  private async require(id: string): Promise<PurchaseOrder> {
    const po = await this.getById(id);
    if (!po) {
      throw new DbError('SQLITE_CONSTRAINT', `Purchase order "${id}" does not exist.`);
    }
    return po;
  }

  private async requireLine(lineId: string): Promise<PurchaseOrderLine> {
    const line = await this.getLine(lineId);
    if (!line) {
      throw new DbError('SQLITE_CONSTRAINT', `Purchase order line "${lineId}" does not exist.`);
    }
    return line;
  }
}
