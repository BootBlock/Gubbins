/**
 * Snapshot → headless database hydration (Phase HA-1).
 *
 * Turns an `itemgubbins-sync.json` snapshot (the versioned-JSON the PWA's FS-Access sync
 * writes to a shared folder) into a fully-queryable, in-memory itemGubbins database, by
 * running the app's *own* code end-to-end:
 *
 *   1. {@link parseBackupJson} validates the envelope and refuses a snapshot from a
 *      newer PWA build (the `formatVersion` guard — see "version skew" below).
 *   2. The migration engine builds the exact production schema (FTS5 + all triggers).
 *   3. {@link restoreSnapshot} UPSERTs every synced table, the append-only history
 *      ledger and the tag edges — the same path "Import backup" uses in the app.
 *
 * The result is a ready {@link IDatabaseDriver} the query layer (HA-2) drives through
 * the real repositories, so bridge answers match the app exactly. Read-only after
 * this point: hydration is the only write.
 */
import { readFile } from 'node:fs/promises';
import { errorMessage } from './errors.ts';
import { migrations } from '@/db/migrations';
import { runMigrations } from '@/db/migrations/engine';
import type { MigrationReport } from '@/db/migrations';
import { parseBackupJson } from '@/features/sync/backup';
import { restoreSnapshot } from '@/features/sync/snapshot';
import type { SyncSnapshot } from '@/features/sync/types';
import type { IDatabaseDriver } from '@/db/rpc/driver';
import { createNodeDriver, type NodeDriver } from './node-driver.ts';
import { detectSource, hydrateFromSqliteFile } from './sqlite-source.ts';

export interface HydrateResult {
  /** A ready, migrated, snapshot-loaded driver. Caller owns it and must `close()`. */
  readonly driver: NodeDriver;
  /** The parsed snapshot envelope (its `formatVersion`, `generatedAt`, …). */
  readonly snapshot: SyncSnapshot;
  /** What the migration engine did to reach the target schema. */
  readonly migration: MigrationReport;
}

/**
 * Hydrate from an already-read snapshot JSON string. Throws a clear error on a
 * malformed envelope or a future `formatVersion` (the {@link parseBackupJson} guard).
 *
 * No baseline check here, unlike the raw-`.sqlite` path (issue #507). The schema is built from
 * *this* build's own baseline a line below, so its stamp is this build's by construction — and
 * `app_meta`, which holds the stamp, is device-local rather than synced, so {@link restoreSnapshot}
 * cannot overwrite it with the exporting device's. A snapshot from another revision is *tolerated*
 * rather than refused, which is the JSON format's whole point: `formatVersion` turns away a newer
 * envelope, and the restore writes each row through the schema dictionary of the schema it just
 * built, so a column this build no longer has is dropped instead of failing the insert.
 */
export async function hydrateFromJson(text: string): Promise<HydrateResult> {
  // Validate (and refuse newer-format) BEFORE building anything, so a bad file is a
  // cheap, clear failure rather than a half-built database.
  const snapshot = parseBackupJson(text);

  const driver = createNodeDriver();
  const migration = await runMigrations(driver, migrations);
  await restoreSnapshot(driver, snapshot);

  return { driver, snapshot, migration };
}

/**
 * Hydrate from a data-source file on disk (read-only). Auto-detects the source:
 *
 *   - a **JSON snapshot** (`itemgubbins-sync.json`, the FS-Access sync output) → {@link hydrateFromJson};
 *   - a **raw `.sqlite` export** (the whole DB file, `src/features/export/*`) →
 *     {@link hydrateFromSqliteFile} (copy → open → migrate).
 *
 * Either way the returned {@link HydrateResult} is identical in shape, so the watcher, CLI,
 * query core, HTTP API and MCP server consume it unchanged.
 */
export async function hydrateFromFile(path: string): Promise<HydrateResult> {
  if ((await detectSource(path)) === 'sqlite') {
    return hydrateFromSqliteFile(path);
  }

  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    const reason = errorMessage(err);
    throw new Error(`Could not read the snapshot file at "${path}": ${reason}`, { cause: err });
  }
  return hydrateFromJson(text);
}

export type { IDatabaseDriver };
