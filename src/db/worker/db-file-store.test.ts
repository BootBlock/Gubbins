/**
 * The worker-side database-file operations (issue #255).
 *
 * Under the `opfs-sahpool` VFS the database is not a file any directory handle can reach, so a
 * restore that wrote the plain OPFS path would appear to succeed and change nothing — the exact
 * silent failure these tests exist to prevent. They pin that each operation goes through the
 * pool when the pool is what holds the data, and through OPFS when it isn't.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { PlainDatabase } from '../db-storage';
import type { StoredDatabase } from '../rpc/protocol';

const resolveVfsTarget = vi.hoisted(() => vi.fn());
const pool = vi.hoisted(() => ({
  getFileNames: vi.fn(() => ['/itemgubbins.sqlite3']),
  exportFile: vi.fn(async () => new Uint8Array([1, 2, 3])),
  importDb: vi.fn(async () => 4096),
  unlink: vi.fn(() => true),
  wipeFiles: vi.fn(async () => {}),
}));

const repairedOrStored = vi.hoisted(() =>
  vi.fn(async (bytes: Uint8Array, _journal?: Uint8Array) => ({ bytes, repaired: true })),
);
const readLegacyPoolDatabase = vi.hoisted(() => vi.fn(async () => null as StoredDatabase | null));

vi.mock('./sqlite-bootstrap', () => ({
  resolveVfsTarget,
  repairedOrStored,
  readLegacyPoolDatabase,
  loadSahPool: async () => pool,
}));

const writePlainDatabaseFile = vi.hoisted(() =>
  vi.fn(async () => ({ staleSidecar: null, cause: undefined })),
);
const deletePlainDatabaseFiles = vi.hoisted(() => vi.fn(async () => {}));
const deleteLegacySahPoolStore = vi.hoisted(() => vi.fn(async () => {}));
const readPlainDatabaseFile = vi.hoisted(() => vi.fn(async () => null as PlainDatabase | null));

vi.mock('../db-storage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../db-storage')>()),
  writePlainDatabaseFile,
  deletePlainDatabaseFiles,
  deleteLegacySahPoolStore,
  readPlainDatabaseFile,
}));

import { readDatabaseFile, wipeDatabaseFiles, writeDatabaseFile } from './db-file-store';

beforeEach(() => {
  vi.clearAllMocks();
  pool.getFileNames.mockReturnValue(['/itemgubbins.sqlite3']);
});

describe('on the opfs-sahpool VFS', () => {
  beforeEach(() => resolveVfsTarget.mockResolvedValue('sahpool'));

  it('exports the database through the pool rather than the OPFS path', async () => {
    expect(await readDatabaseFile()).toEqual({ bytes: new Uint8Array([1, 2, 3]), repaired: true });
    expect(readPlainDatabaseFile).not.toHaveBeenCalled();
  });

  it('reports no database when the pool holds none', async () => {
    pool.getFileNames.mockReturnValue([]);
    expect(await readDatabaseFile()).toBeNull();
    expect(pool.exportFile).not.toHaveBeenCalled();
  });

  it('exports a database still under the former name when the pool holds none', async () => {
    pool.getFileNames.mockReturnValue([]);
    readLegacyPoolDatabase.mockResolvedValueOnce({ bytes: new Uint8Array([7]), repaired: true });
    expect(await readDatabaseFile()).toEqual({ bytes: new Uint8Array([7]), repaired: true });
  });

  it('wipes the pool under the former name too, so the next boot cannot adopt it', async () => {
    await wipeDatabaseFiles();
    expect(pool.wipeFiles).toHaveBeenCalled();
    expect(deleteLegacySahPoolStore).toHaveBeenCalled();
  });

  it('imports a restore into the pool and clears the sidecars it left behind', async () => {
    const bytes = new Uint8Array([4, 5, 6]);

    expect(await writeDatabaseFile(bytes)).toEqual({ staleSidecar: null });

    expect(pool.importDb).toHaveBeenCalledWith('/itemgubbins.sqlite3', bytes);
    expect(pool.unlink.mock.calls.map(([name]) => name)).toEqual([
      '/itemgubbins.sqlite3-journal',
      '/itemgubbins.sqlite3-wal',
      '/itemgubbins.sqlite3-shm',
    ]);
    expect(writePlainDatabaseFile).not.toHaveBeenCalled();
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
    expect(pool.importDb).not.toHaveBeenCalled();
  });

  it('reads the plain file together with its journal, and reports when there is none', async () => {
    expect(await readDatabaseFile()).toBeNull();

    readPlainDatabaseFile.mockResolvedValueOnce({
      file: new File(['data'], 'itemgubbins.sqlite3'),
      journal: new File(['undo'], 'itemgubbins.sqlite3-journal'),
    });
    await readDatabaseFile();
    const bytes = (text: string) => new Uint8Array(new TextEncoder().encode(text));
    expect(repairedOrStored).toHaveBeenCalledWith(bytes('data'), bytes('undo'));
  });

  it('deletes the plain file and its sidecars on a purge', async () => {
    await wipeDatabaseFiles();
    expect(deletePlainDatabaseFiles).toHaveBeenCalledOnce();
    expect(pool.wipeFiles).not.toHaveBeenCalled();
  });
});
