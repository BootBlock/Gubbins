/**
 * The strongly typed RPC protocol spoken across the worker bridge (spec §2.2.3).
 *
 * Every call from the main thread is wrapped in an envelope carrying a correlation
 * `id`; the worker replies with the matching `id` and either a result or a
 * serialised error. This is a hand-rolled, promise-based postMessage wrapper —
 * chosen over Comlink to keep the bundle lean (§2.4.3) and the test-time mock
 * trivial (§8.5.3). Messages are structured-clone-safe (no functions/classes).
 */
import { isSerializedDbError, type SerializedDbError } from '../errors';
import type { SqlParams, SqlStatement, SqlRow, SqlExecuteResult } from './driver';
import type { DatabaseBuild, DatabaseLocation, StartPlan } from '../db-storage';
import type { SnapshotMergeRequest, SnapshotMergeResult } from '@/features/sync/merge';
import type { SyncSnapshot } from '@/features/sync/types';

/** Snapshot of the live database/VFS state, returned by `init` and `diagnostics`. */
export interface DbDiagnostics {
  readonly sqliteVersion: string;
  /** Whether the FTS5 extension is compiled in — verified at boot (spec §2.2.1a). */
  readonly fts5Available: boolean;
  /** The active Virtual File System name (expected: an OPFS VFS). */
  readonly vfs: string;
  /** Whether the connection is actually backed by OPFS (not :memory:). */
  readonly opfs: boolean;
  /** Current schema version from `PRAGMA user_version` (spec §2.3.1). */
  readonly userVersion: number;
  /** The database filename/path in the VFS. */
  readonly filename: string;
}

/** A copy of the database as it is stored on this device. */
export interface StoredDatabase {
  readonly bytes: Uint8Array;
  /**
   * False when the database has a journal that could not be applied. The copy is then the best there
   * is, but it may hold half of the last change, and the user must be told.
   */
  readonly repaired: boolean;
}

/** The outcome of `writeDatabaseFile` — replacing the stored database (issue #255). */
export interface WriteDatabaseFileResult {
  /**
   * The journal sidecar that could not be removed *after* the new bytes committed, if any.
   * Reported rather than thrown because the write itself succeeded: the caller finishes its
   * work and then refuses to reload, instead of unwinding a restore that already landed (#203).
   */
  readonly staleSidecar: string | null;
}

/** A database under the app's former name, beside this build's own: see `worker/leftover-database.ts`. */
export interface LeftoverDatabase {
  readonly store: DatabaseLocation['store'];
  /** Another value whenever the database was changed. */
  readonly fingerprint: string;
  /** False when nobody put anything in it. */
  readonly hasContent: boolean;
}

/** What the page knows already, so that a start does not have to read a whole database to find it out again. */
export interface KnownLeftovers {
  /** Fingerprints of the ones that the user is not to be told about. */
  readonly ignored: readonly string[];
  /** Fingerprints of the ones that were found to have content. */
  readonly withContent: readonly string[];
}

/** Everything that a backup needs from a {@link LeftoverDatabase}. */
export interface LeftoverCopy {
  /** The database file, with its journal applied where that is possible. */
  readonly bytes: Uint8Array;
  /** The journal, only beside a database that could not be read at all. */
  readonly journal: Uint8Array | null;
  /** The same data in the portable form that a backup is merged from, or `null` when it could not be read. */
  readonly snapshot: SyncSnapshot | null;
  /** What built it, or `null` where it does not say. */
  readonly baselineRevision: string | null;
  /** False when some of it could not be read, so that this is not a reason to delete the original. */
  readonly complete: boolean;
  /** Identifies the content that was copied, for `deleteLeftoverDatabase`. */
  readonly digest: string;
}

/** `changed` means that it is not the database that was copied, and that nothing was deleted. */
export type LeftoverDeletion = 'deleted' | 'changed';

/** The request union — every supported worker operation. */
export type DbRequest =
  /** Open the database. `expected` is the build that has it, as `checkLegacyAdoption` said. */
  | { readonly kind: 'init'; readonly expected: StartPlan }
  | { readonly kind: 'diagnostics' }
  | { readonly kind: 'exportBinary' }
  | { readonly kind: 'query'; readonly sql: string; readonly params?: SqlParams }
  | { readonly kind: 'execute'; readonly sql: string; readonly params?: SqlParams }
  | { readonly kind: 'transaction'; readonly statements: readonly SqlStatement[] }
  | { readonly kind: 'verifyBinary'; readonly bytes: Uint8Array }
  /**
   * Issue #255: read, replace or clear the stored database *file* without opening it. Only the
   * worker can do this on the `opfs-sahpool` fallback VFS, whose files are not reachable by
   * name through OPFS — and only the worker knows which VFS a fresh install will boot into.
   */
  | { readonly kind: 'readDatabaseFile' }
  /** Make sure that a database from before the rename can be adopted, before anything else moves. */
  | { readonly kind: 'checkLegacyAdoption'; readonly hadDatabase: boolean }
  /** Which build has the database: see `locateDatabase`. */
  | { readonly kind: 'findDatabaseBuild' }
  | { readonly kind: 'writeDatabaseFile'; readonly bytes: Uint8Array }
  | { readonly kind: 'wipeDatabaseFiles' }
  /** The three operations on a database of the former name beside this build's own. */
  | { readonly kind: 'findLeftoverDatabases'; readonly known: KnownLeftovers }
  | { readonly kind: 'copyLeftoverDatabase'; readonly store: LeftoverDatabase['store'] }
  | {
      readonly kind: 'deleteLeftoverDatabase';
      readonly store: LeftoverDatabase['store'];
      readonly digest: string;
    }
  /**
   * Issue #173: run a whole sync merge in the worker — read the local snapshot, reconcile it
   * against the remote, apply the plan, and return the merged snapshot to push. A coarser
   * operation than the rest of this protocol by design: the alternative is the main thread
   * materialising the entire database as one object and reconciling it synchronously, which
   * freezes the UI for the duration at any real inventory size.
   */
  | { readonly kind: 'snapshotMerge'; readonly request: SnapshotMergeRequest }
  | { readonly kind: 'close' };

/**
 * Which schema a candidate database was built by, read from the candidate itself (issue #501).
 *
 * The two values the boot sequence judges a database on — `PRAGMA user_version` and the baseline
 * fingerprint the schema stamps into `app_meta`. Reported so a destructive restore can refuse a
 * structurally perfect database that this build could not open, *before* it overwrites the live one.
 */
export interface CandidateSchemaIdentity {
  /** `PRAGMA user_version` — the migration version the file records (spec §2.3.1). */
  readonly userVersion: number;
  /**
   * The `app_meta` baseline fingerprint, or `null` where the database is old enough to predate
   * stamping. Both are refusable; `null` is not "unknown" (see `schema` on
   * {@link VerifyBinaryResult}).
   */
  readonly baselineRevision: string | null;
}

/** The outcome of `verifyBinary` — an integrity check of candidate database bytes (issue #198). */
export interface VerifyBinaryResult {
  readonly ok: boolean;
  readonly problems: readonly string[];
  /**
   * What schema built the candidate (issue #501), or `null` where that could not be read at all —
   * a distinction kept for the reason issue #500 established: concluding "incompatible" from a
   * read that merely *failed* would refuse a database that is in fact perfectly restorable.
   */
  readonly schema: CandidateSchemaIdentity | null;
}

/** Maps each request kind to its successful result type (documentation + driver casts). */
export interface DbResultMap {
  readonly init: DbDiagnostics;
  readonly diagnostics: DbDiagnostics;
  /** Raw .sqlite binary for the Safe Mode rescue (spec §3). */
  readonly exportBinary: Uint8Array;
  readonly query: readonly SqlRow[];
  readonly execute: SqlExecuteResult;
  readonly transaction: null;
  /** Integrity check of candidate restore bytes, run before they overwrite anything (#198). */
  readonly verifyBinary: VerifyBinaryResult;
  /** The stored database's raw bytes, or `null` where this origin has none (#255). */
  readonly readDatabaseFile: StoredDatabase | null;
  readonly checkLegacyAdoption: StartPlan;
  readonly findDatabaseBuild: DatabaseBuild | null;
  readonly writeDatabaseFile: WriteDatabaseFileResult;
  readonly wipeDatabaseFiles: null;
  readonly findLeftoverDatabases: readonly LeftoverDatabase[];
  readonly copyLeftoverDatabase: LeftoverCopy | null;
  readonly deleteLeftoverDatabase: LeftoverDeletion;
  /** The merged snapshot plus the merge's counters, ready to push (#173). */
  readonly snapshotMerge: SnapshotMergeResult;
  readonly close: null;
}

export type DbRequestKind = DbRequest['kind'];

/** Main thread → worker. */
export interface RpcRequestEnvelope {
  readonly id: string;
  readonly request: DbRequest;
}

/** Worker → main thread. */
export type RpcResponseEnvelope =
  | { readonly id: string; readonly ok: true; readonly result: unknown }
  | { readonly id: string; readonly ok: false; readonly error: SerializedDbError };

/**
 * Type guard for inbound response envelopes on the main thread.
 *
 * Checks the payload of whichever arm `ok` selects, not just `ok`'s type: the driver hands
 * `error` straight to `DbError.fromSerialized`, so an `ok: false` envelope without a well-formed
 * error would fail *inside* the rejection path rather than surfacing as a database error.
 */
export function isRpcResponseEnvelope(value: unknown): value is RpcResponseEnvelope {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as { id?: unknown; ok?: unknown; error?: unknown };
  if (typeof candidate.id !== 'string') return false;
  // `result` is `unknown`, so its presence is all there is to prove — and `undefined` is a
  // legitimate result, which is why this is `in` rather than a value check.
  if (candidate.ok === true) return 'result' in candidate;
  if (candidate.ok === false) return isSerializedDbError(candidate.error);
  return false;
}
