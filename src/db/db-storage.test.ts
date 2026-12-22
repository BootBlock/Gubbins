// @vitest-environment node
/**
 * A restore into the plain store, by the page and by a worker that starts at the same moment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../test/simulated-opfs';
import { finishPlainRestore, locateDatabase, withRestoreLock, writePlainDatabaseFile } from './db-storage';

/** A database, as far as its first bytes say. */
const database = (content: string) => new TextEncoder().encode(`SQLite format 3\0${content}`);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function stubOpfs(move: MoveSupport, extra?: Record<string, unknown>) {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  opfs.write('itemgubbins.sqlite3', database('previous'));
  opfs.write('itemgubbins.sqlite3-journal', 'log');
  return opfs.install(extra);
}

/** What a worker does with a restored file when it starts. */
const finish = () => withRestoreLock(finishPlainRestore);

afterEach(() => vi.unstubAllGlobals());

describe('writePlainDatabaseFile', () => {
  it.each(['every-form', 'onto-nothing', 'none'] as const)(
    'leaves the restored database when a worker finishes the restore at the same moment (move: %s)',
    async (move) => {
      // Without one lock for both, one puts the file in place and the other removes it as the previous one.
      for (let offset = -40; offset < 40; offset += 1) {
        const opfs = stubOpfs(move);
        // The worker is the first of the two when the offset is negative.
        const [first, second] = [() => writePlainDatabaseFile(database('restored')), finish];
        const order = offset < 0 ? [second, first] : [first, second];
        const one = order[0]();
        for (let tick = 0; tick < Math.abs(offset); tick += 1) await Promise.resolve();
        const results = await Promise.all([one, order[1]()]);
        const written = results[offset < 0 ? 1 : 0];

        expect(written.staleSidecar, `offset ${offset}`).toBeNull();
        expect(opfs.texts(), `offset ${offset}`).toEqual({
          'itemgubbins.sqlite3': text(database('restored')),
        });
      }
    },
  );

  it('works without the lock when the browser refuses it, and does the work once', async () => {
    const refused = () => Promise.reject(new DOMException('Denied.', 'SecurityError'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const opfs = stubOpfs('every-form', { locks: { request: refused } });
    expect(await writePlainDatabaseFile(database('restored'))).toMatchObject({ staleSidecar: null });
    expect(opfs.texts()).toEqual({
      'itemgubbins.sqlite3': text(database('restored')),
      'itemgubbins.sqlite3.lock': '',
    });

    // A failure of the work itself is not a refused lock.
    stubOpfs('every-form');
    const work = vi.fn(() => Promise.reject(new Error('the work failed')));
    await expect(withRestoreLock(work)).rejects.toThrow('the work failed');
    expect(work).toHaveBeenCalledOnce();
  });

  it('waits, as a page, for a worker that has the lock file, where the browser gives no lock', async () => {
    const opfs = stubOpfs('every-form', { locks: undefined });
    const root = await navigator.storage.getDirectory();
    const lock = await root.getFileHandle('itemgubbins.sqlite3.lock', { create: true });
    const held = await lock.createSyncAccessHandle();
    // A page has no sync access handles.
    Object.defineProperty(Object.getPrototypeOf(lock), 'createSyncAccessHandle', { value: undefined });
    try {
      const before = opfs.texts();
      const written = writePlainDatabaseFile(database('restored'));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(opfs.texts()).toEqual(before);
      held.close();
      expect(await written).toMatchObject({ staleSidecar: null });
      expect(opfs.texts()['itemgubbins.sqlite3']).toBe(text(database('restored')));
      // It let go of the file, for the next one.
      await expect(withRestoreLock(async () => 'done')).resolves.toBe('done');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('is not a failure when the browser reports one after it stored the file', async () => {
    const opfs = stubOpfs('every-form');
    const root = await navigator.storage.getDirectory();
    const handles = Object.getPrototypeOf(await root.getFileHandle('itemgubbins.sqlite3'));
    const { createWritable } = handles;
    vi.spyOn(handles, 'createWritable').mockImplementation(async function (this: FileSystemFileHandle) {
      const stream = await createWritable.call(this);
      return {
        ...stream,
        close: async () => {
          await stream.close();
          throw new DOMException('', 'UnknownError');
        },
      };
    });
    expect(await writePlainDatabaseFile(database('restored'))).toMatchObject({ staleSidecar: null });
    vi.restoreAllMocks();
    expect(opfs.texts()).toEqual({ 'itemgubbins.sqlite3': text(database('restored')) });
  });

  it('is found by whoever looks for the database at that moment', async () => {
    for (let offset = 0; offset < 60; offset += 1) {
      const opfs = stubOpfs('every-form');
      opfs.write('itemgubbins.sqlite3.restored', database('restored'));
      const page = finish();
      for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
      const read = async (found: Awaited<ReturnType<typeof locateDatabase>>) =>
        (await found!.read()).file.text();
      const found = await locateDatabase();
      // The file can go after it was found, too. Then it is an error, and not another database.
      const content = await read(found).catch(async (error: DOMException) => {
        expect(error.name).toBe('NotFoundError');
        return read(await locateDatabase());
      });
      expect(content, `offset ${offset}`).toBe(text(database('restored')));
      await page;
    }
  });

  it('reports a restore that is certain and not finished, instead of a failure', async () => {
    // The next start opens the restored database, so the photos of the backup must still be written.
    const opfs = stubOpfs('every-form');
    const getDirectory = navigator.storage.getDirectory.bind(navigator.storage);
    let stored = false;
    opfs.failBefore = (operation) => {
      stored ||= operation === 'write itemgubbins.sqlite3.restored';
      return false;
    };
    vi.spyOn(navigator.storage, 'getDirectory').mockImplementation(async () => {
      if (stored) throw new DOMException('', 'UnknownError');
      return getDirectory();
    });

    const result = await writePlainDatabaseFile(database('restored'));
    expect(result).toMatchObject({ staleSidecar: 'itemgubbins.sqlite3', cause: { name: 'UnknownError' } });

    vi.restoreAllMocks();
    expect(text(new Uint8Array(await (await (await locateDatabase())!.read()).file.arrayBuffer()))).toBe(
      text(database('restored')),
    );
  });

  it('rejects, and keeps the previous database and its journal, when the new one cannot be stored', async () => {
    const opfs = stubOpfs('every-form');
    opfs.failBefore = (operation) => operation === 'write itemgubbins.sqlite3.restored';
    await expect(writePlainDatabaseFile(database('restored'))).rejects.toThrow(/interrupted/);
    expect(opfs.texts()).toEqual({
      'itemgubbins.sqlite3': text(database('previous')),
      'itemgubbins.sqlite3-journal': 'log',
    });
  });
});
