/**
 * The worker-side database-file operations (issue #255).
 *
 * Under the `opfs-sahpool` VFS the database is not a file any directory handle can reach, so a
 * restore that wrote the plain OPFS path would appear to succeed and change nothing — the exact
 * silent failure these tests exist to prevent. They pin that each operation goes through the
 * pool when the pool is what holds the data, and through OPFS when it isn't. The copies and restores
 * themselves run against the real library in `sqlite-bootstrap.pool.test.ts`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const resolveVfsTarget = vi.hoisted(() => vi.fn());
const pool = vi.hoisted(() => ({ wipeFiles: vi.fn(async () => {}) }));

vi.mock('./sqlite-bootstrap', () => ({
  resolveVfsTarget,
  loadSahPool: async () => pool,
}));

const writePlainDatabaseFile = vi.hoisted(() =>
  vi.fn(async () => ({ staleSidecar: null, cause: undefined })),
);
const deletePlainDatabaseFiles = vi.hoisted(() => vi.fn(async () => {}));
const deleteLegacySahPoolStore = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('../db-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db-storage')>()),
  writePlainDatabaseFile,
  deletePlainDatabaseFiles,
  deleteLegacySahPoolStore,
}));

import { wipeDatabaseFiles, writeDatabaseFile } from './db-file-store';

beforeEach(() => {
  vi.clearAllMocks();
});

describe('on the opfs-sahpool VFS', () => {
  beforeEach(() => resolveVfsTarget.mockResolvedValue('sahpool'));

  it('wipes the pool under the former name too, so the next boot cannot adopt it', async () => {
    await wipeDatabaseFiles();
    expect(pool.wipeFiles).toHaveBeenCalled();
    expect(deleteLegacySahPoolStore).toHaveBeenCalled();
  });

  it('lets the VFS blank its own files on a purge', async () => {
    await wipeDatabaseFiles();
    expect(pool.wipeFiles).toHaveBeenCalledOnce();
    expect(deletePlainDatabaseFiles).not.toHaveBeenCalled();
  });
});

describe('on the primary OPFS VFS', () => {
  beforeEach(() => resolveVfsTarget.mockResolvedValue('opfs'));

  it('writes the plain file, and reports a sidecar it could not clear', async () => {
    writePlainDatabaseFile.mockResolvedValue({ staleSidecar: 'itemgubbins.sqlite3-wal', cause: undefined });

    expect(await writeDatabaseFile(new Uint8Array([7]))).toEqual({ staleSidecar: 'itemgubbins.sqlite3-wal' });
  });

  it('deletes the plain file and its sidecars on a purge', async () => {
    await wipeDatabaseFiles();
    expect(deletePlainDatabaseFiles).toHaveBeenCalledOnce();
    expect(pool.wipeFiles).not.toHaveBeenCalled();
  });
});
