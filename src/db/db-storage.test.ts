// @vitest-environment node
/**
 * A restore into the plain store, by the page and by a worker that starts at the same moment.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../test/simulated-opfs';
import { finishPlainRestore, locateDatabase, writePlainDatabaseFile } from './db-storage';

/** A database, as far as its first bytes say. */
const database = (content: string) => new TextEncoder().encode(`SQLite format 3\0${content}`);
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

/** Web Locks for one origin: each request waits for the one before it under the same name. */
function simulatedLocks() {
  const last = new Map<string, Promise<unknown>>();
  return {
    request<T>(name: string, work: () => Promise<T>): Promise<T> {
      const result = (last.get(name) ?? Promise.resolve()).then(work);
      last.set(
        name,
        result.catch(() => {}),
      );
      return result;
    },
  };
}

function stubOpfs(move: MoveSupport, extra: Record<string, unknown> = { locks: simulatedLocks() }) {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  opfs.write('itemgubbins.sqlite3', database('previous'));
  opfs.write('itemgubbins.sqlite3-journal', 'log');
  return opfs.install(extra);
}

afterEach(() => vi.unstubAllGlobals());

describe('writePlainDatabaseFile', () => {
  it.each(['every-form', 'onto-nothing', 'none'] as const)(
    'leaves the restored database when a worker finishes the restore at the same moment (move: %s)',
    async (move) => {
      // Without one lock for both, one puts the file in place and the other removes it as the previous one.
      for (let offset = 0; offset < 40; offset += 1) {
        const opfs = stubOpfs(move);
        const page = writePlainDatabaseFile(database('restored'));
        for (let tick = 0; tick < offset; tick += 1) await Promise.resolve();
        const [written] = await Promise.all([page, finishPlainRestore()]);

        expect(written.staleSidecar, `offset ${offset}`).toBeNull();
        expect(opfs.texts(), `offset ${offset}`).toEqual({
          'itemgubbins.sqlite3': text(database('restored')),
        });
      }
    },
  );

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
