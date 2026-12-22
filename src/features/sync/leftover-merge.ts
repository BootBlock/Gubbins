/**
 * What makes the sync merge fit for a copy of a database that an old copy of the app left on a device.
 *
 * The two databases can have the same records, because one can start from a backup of the other. So the copy is
 * merged as a peer is, and the newest version of a record stays. But it is not a live peer, and the merge is a
 * way to *add* what it has. {@link prepareLeftover} settles the differences before `reconcile` compares them:
 *
 *  - Nothing here is deleted because it was deleted there.
 *  - A record that is here stays when both have the same time.
 *  - A record that was deleted here stays deleted, unless an item that is new here needs it. A live peer would
 *    first adopt the deletion, and move its own stock out of a deleted location. This one never does that,
 *    so its new items would arrive with no stock at all.
 */
import type { HistoryAction } from '@/db/repositories/constants';
import { SYNC_TABLES } from '@/db/repositories/tombstone';
import type { SqlRow } from '@/db/rpc/driver';
import { ALWAYS_PRESENT_ROW_IDS, refsFor, type SnapshotFkRef } from './snapshot-integrity';
import type { SyncSnapshot, SyncTable, Tombstone } from './types';

const keyOf = (table: string, id: unknown): string => `${table}\0${String(id)}`;
const HISTORY_CLEARED: HistoryAction = 'HISTORY_CLEARED';

/** The rows that this one cannot be without. An item is one only for what belongs to it. */
const isRequired = ({ nullable, fallback }: SnapshotFkRef) => !nullable && fallback === undefined;

export function prepareLeftover(
  local: SyncSnapshot,
  leftover: SyncSnapshot,
): { readonly local: SyncSnapshot; readonly remote: SyncSnapshot } {
  const present = new Map<string, number>();
  for (const [table, ids] of Object.entries(ALWAYS_PRESENT_ROW_IDS)) {
    for (const id of ids) present.set(keyOf(table, id), Infinity);
  }
  for (const table of SYNC_TABLES) {
    for (const row of local.tables[table] ?? []) present.set(keyOf(table, row.id), Number(row.updated_at));
  }
  const deletedAt = new Map(local.tombstones.map((t) => [keyOf(t.tableName, t.id), t.deletedAt]));
  const rowsOf = (table: SyncTable) => leftover.tables[table] ?? [];

  /** The rows of the copy that do not come here, and when they were deleted here. */
  const gone = new Map<string, number>();
  /** The rows of the copy that are new here, and are no remains of something that was deleted here. */
  const isNew = new Set<string>();
  // Parents come first in this list, so each row finds out what became of its own.
  for (const table of SYNC_TABLES) {
    const required = refsFor(table).filter(isRequired);
    // A row that belongs to an item is new with the item, and with nothing else that it names.
    const owners = required.some(({ parent }) => parent === 'items')
      ? required.filter(({ parent }) => parent === 'items')
      : required;
    for (const row of rowsOf(table)) {
      const key = keyOf(table, row.id);
      if (present.has(key)) continue;
      const updatedAt = Number(row.updated_at);
      const deleted = deletedAt.get(key);
      if (deleted !== undefined && deleted >= updatedAt) {
        gone.set(key, deleted);
        continue;
      }
      const lost = required.filter(({ col, parent }) => gone.has(keyOf(parent, row[col])));
      const last = Math.max(...lost.map(({ col, parent }) => gone.get(keyOf(parent, row[col]))!));
      // Without a parent it went with that parent, which leaves no record of its own.
      const isRemains =
        lost.length > 0 &&
        (lost.some(({ parent }) => parent === 'items') ||
          (updatedAt <= last && !owners.some(({ col, parent }) => isNew.has(keyOf(parent, row[col])))));
      if (isRemains) gone.set(key, Math.max(last, updatedAt));
      else isNew.add(key);
    }
  }

  // Bring back what the new rows need. Children come first here, so what they bring back is then asked too.
  const back = new Map<string, number>();
  for (const table of [...SYNC_TABLES].reverse()) {
    // An item needs its location as well: its stock is there.
    const needed = refsFor(table).filter(
      (ref) => isRequired(ref) || (table === 'items' && ref.parent === 'locations'),
    );
    for (const row of rowsOf(table)) {
      const key = keyOf(table, row.id);
      if (!isNew.has(key) && !back.has(key)) continue;
      for (const { col, parent } of needed) {
        const wanted = keyOf(parent, row[col]);
        const deleted = gone.get(wanted);
        if (deleted === undefined) continue;
        gone.delete(wanted);
        back.set(wanted, deleted);
      }
    }
  }
  // What was in a location comes back with it, and so on. What belongs to an item does not: it moved on.
  for (const table of SYNC_TABLES) {
    const required = refsFor(table).filter(isRequired);
    if (required.length === 0 || required.some(({ parent }) => parent === 'items')) continue;
    for (const row of rowsOf(table)) {
      const key = keyOf(table, row.id);
      if (!gone.has(key) || deletedAt.has(key)) continue;
      if (!required.some(({ col, parent }) => gone.has(keyOf(parent, row[col])))) gone.delete(key);
    }
  }

  const arrives = new Set(
    SYNC_TABLES.flatMap((table) => rowsOf(table).map((row) => keyOf(table, row.id))).filter(
      (key) => !gone.has(key),
    ),
  );
  const tables: Record<string, readonly SqlRow[]> = { ...leftover.tables };
  const cascaded: Tombstone[] = [];
  for (const table of SYNC_TABLES) {
    const optional = refsFor(table).filter((ref) => !isRequired(ref));
    const rows: SqlRow[] = [];
    for (const row of rowsOf(table)) {
      const id = String(row.id);
      const key = keyOf(table, id);
      if (present.get(key) === Number(row.updated_at)) continue;
      const lostAt = gone.get(key);
      // `reconcile` keeps a deleted row out, and repairs what names it. So it has to know of each one.
      if (lostAt !== undefined && !deletedAt.has(key)) {
        cascaded.push({ tableName: table, id, deletedAt: lostAt });
      }
      const next: Record<string, SqlRow[string]> = { ...row };
      // Later than its deletion, so that it comes back here and on every device that knows of the deletion.
      const deleted = back.has(key) ? deletedAt.get(key) : undefined;
      if (deleted !== undefined) next.updated_at = Math.max(deleted + 1, Number(row.updated_at));
      for (const { col, parent, fallback } of optional) {
        const value = row[col];
        if (value === null || value === undefined) continue;
        const wanted = keyOf(parent, value);
        if (!present.has(wanted) && !arrives.has(wanted)) next[col] = fallback ?? null;
      }
      rows.push(next);
    }
    tables[table] = rows;
  }

  return {
    local: { ...local, tombstones: [...local.tombstones, ...cascaded] },
    remote: {
      ...leftover,
      tables,
      tombstones: [],
      // For an item that is here, this would delete its history here as well.
      itemHistory: leftover.itemHistory.filter(
        ({ action, item_id }) => action !== HISTORY_CLEARED || !present.has(keyOf('items', item_id)),
      ),
    },
  };
}
