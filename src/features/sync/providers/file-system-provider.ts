/**
 * File System Access CloudProvider adapter (spec §2 Data Persistence, §1.2, Phase 7).
 *
 * Treats a user-chosen local directory as the "remote": the merged snapshot is
 * written there as a single versioned JSON file (mirroring the §2 backup payload),
 * so two devices pointed at the same synced folder (a cloud-drive mount, a USB key)
 * reconcile through it with no provider SDK. Browser-only and feature-detected — the
 * directory handle can only be obtained from a user gesture, so {@link connectFileSystemProvider}
 * must be called from a click handler.
 */
import { hasFileSystemAccess } from '@/lib/env/feature-detection';
import type { CloudProvider } from '../provider';
import { parseBackupJson, snapshotToBackupJson } from '../backup';
import { REMOTE_CORRUPT_MESSAGE, REMOTE_UNREADABLE_MESSAGE, SyncRemoteUnreadableError } from '../sync-errors';
import type { SyncSnapshot } from '../types';
import {
  forgetSyncDirectory,
  handlePermission,
  loadSyncDirectory,
  persistSyncDirectory,
  reconnectAction,
  type PersistableDirectoryHandle,
} from './fs-handle-store';

const DEFAULT_FILE_NAME = 'itemgubbins-sync.json';

// Minimal typings — the File System Access API is not fully in lib.dom.
interface FsWritable {
  write(data: string): Promise<void>;
  close(): Promise<void>;
  abort?(): Promise<void>;
}
interface FsFileHandle {
  getFile(): Promise<File>;
  createWritable(): Promise<FsWritable>;
}
interface FsDirectoryHandle extends PersistableDirectoryHandle {
  name: string;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<FsFileHandle>;
}

/**
 * True when `err` is the File System Access API's "this entry does not exist" — the one
 * failure that really does mean an empty remote. Matched on `name` rather than `instanceof
 * DOMException` because the same shape is thrown by test doubles and by non-DOM hosts.
 */
function isNotFound(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'NotFoundError';
}

export class FileSystemCloudProvider implements CloudProvider {
  readonly id = 'file-system';
  readonly label: string;

  private readonly dir: FsDirectoryHandle;
  private readonly fileName: string;

  constructor(dir: FsDirectoryHandle, fileName = DEFAULT_FILE_NAME) {
    this.dir = dir;
    this.fileName = fileName;
    this.label = `Local folder · ${dir.name}`;
  }

  /** A local folder has no authoritative clock, so trust the local one (offset 0). */
  async getServerTime(): Promise<number | null> {
    return null;
  }

  /**
   * Read the shared snapshot, or `null` **only** when the folder genuinely holds none yet.
   *
   * Issue #196: every other failure raises {@link SyncRemoteUnreadableError} instead of
   * answering `null`. `null` sends the engine down the first-publish branch, which replaces
   * the shared file with this device's state — so swallowing a transient read failure (a
   * cloud-drive placeholder not yet materialised, a file locked mid-write by another device,
   * a half-written push, corrupt JSON) silently discards every record that only lives on the
   * other devices, and reports success. Only a `NotFoundError` — the file is not in the
   * directory at all — is a true empty remote.
   */
  async fetchSnapshot(): Promise<SyncSnapshot | null> {
    let text: string;
    try {
      const handle = await this.dir.getFileHandle(this.fileName);
      text = await (await handle.getFile()).text();
    } catch (err) {
      if (isNotFound(err)) return null;
      throw new SyncRemoteUnreadableError(REMOTE_UNREADABLE_MESSAGE, { cause: err });
    }
    // A zero-byte file is not an empty remote: `pushSnapshot` truncates before writing, so
    // this is what an interrupted push leaves behind.
    if (text.trim().length === 0) throw new SyncRemoteUnreadableError(REMOTE_CORRUPT_MESSAGE);
    try {
      return parseBackupJson(text);
    } catch (err) {
      throw new SyncRemoteUnreadableError(REMOTE_CORRUPT_MESSAGE, { cause: err });
    }
  }

  /**
   * Replace the shared snapshot file with `snapshot`.
   *
   * Issue #650: a write that fails must release the stream rather than drop it. `createWritable`
   * stages into a swap file beside the target (Chromium: `itemgubbins-sync.json.crswap`) which only
   * `close()` commits and only `abort()` discards, so a rejected `write()` that does neither
   * strands that file in the folder the user nominated for syncing — where their cloud client then
   * replicates it to every other device — and leaves the stream open for the rest of the session.
   * Aborting there also matches `writePlainDatabaseFile` in `src/db/db-storage.ts`: a partial
   * snapshot must never commit over the good one.
   *
   * A failed `close()` is already terminal for the stream, so aborting it reclaims nothing (per
   * the Streams spec an abort of an errored stream resolves without reaching the sink). The one
   * `catch` still covers both, because the alternative is a branch whose only effect is to skip a
   * call that is a no-op anyway.
   */
  async pushSnapshot(snapshot: SyncSnapshot): Promise<void> {
    const handle = await this.dir.getFileHandle(this.fileName, { create: true });
    const writable = await handle.createWritable();
    try {
      await writable.write(snapshotToBackupJson(snapshot));
      await writable.close();
    } catch (err) {
      // Best-effort: a host may not implement `abort`, and a release that fails must not mask the
      // failure the caller needs to see.
      try {
        await writable.abort?.();
      } catch {
        // Nothing useful to do about a failed release; the error below is the news.
      }
      throw err;
    }
  }
}

/**
 * Prompt for a sync directory and connect a {@link FileSystemCloudProvider}. Must be
 * invoked from a user gesture. Returns null when the API is unsupported or the user
 * cancels the picker. The chosen handle is persisted (Phase 14) so a later session can
 * resume through it without re-prompting.
 */
export async function connectFileSystemProvider(): Promise<FileSystemCloudProvider | null> {
  if (!hasFileSystemAccess() || typeof globalThis === 'undefined') return null;
  const picker = (globalThis as { showDirectoryPicker?: (opts?: unknown) => Promise<FsDirectoryHandle> })
    .showDirectoryPicker;
  if (typeof picker !== 'function') return null;
  try {
    const dir = await picker({ mode: 'readwrite' });
    await persistSyncDirectory(dir);
    return new FileSystemCloudProvider(dir);
  } catch {
    // User cancelled the picker, or permission was denied.
    return null;
  }
}

export interface ReconnectResult {
  /** The reconnected provider, or null when none is available (or a gesture is needed). */
  readonly provider: FileSystemCloudProvider | null;
  /**
   * True when a persisted handle exists but needs a fresh user gesture to re-grant
   * `readwrite` permission — the UI should surface a "Reconnect folder" button that calls
   * this again with `allowPrompt`.
   */
  readonly needsGesture: boolean;
}

const NO_RECONNECT: ReconnectResult = { provider: null, needsGesture: false };

/**
 * Attempt to resume the previously-chosen sync folder (Phase 14). With `allowPrompt`
 * false (e.g. on mount) it only reconnects when the permission is still granted; a handle
 * that needs re-granting returns `needsGesture` so the UI can offer a click. With
 * `allowPrompt` true (inside a user gesture) it requests permission. A handle whose grant
 * is irrecoverable (`denied`/unsupported) is forgotten so it does not nag every load.
 */
export async function reconnectFileSystemProvider(allowPrompt = false): Promise<ReconnectResult> {
  if (!hasFileSystemAccess()) return NO_RECONNECT;
  const handle = (await loadSyncDirectory()) as FsDirectoryHandle | null;
  if (!handle) return NO_RECONNECT;

  const action = reconnectAction(await handlePermission(handle));
  if (action === 'connect') return { provider: new FileSystemCloudProvider(handle), needsGesture: false };
  if (action === 'forget') {
    await forgetSyncDirectory();
    return NO_RECONNECT;
  }

  // action === 'needs-gesture'
  if (!allowPrompt || typeof handle.requestPermission !== 'function') {
    return { provider: null, needsGesture: true };
  }
  try {
    const granted = await handle.requestPermission({ mode: 'readwrite' });
    if (granted === 'granted') {
      return { provider: new FileSystemCloudProvider(handle), needsGesture: false };
    }
  } catch {
    // Fall through — the user denied or the prompt failed.
  }
  return { provider: null, needsGesture: true };
}

/** Forget the persisted sync directory (called on explicit disconnect). */
export async function forgetFileSystemProvider(): Promise<void> {
  await forgetSyncDirectory();
}
