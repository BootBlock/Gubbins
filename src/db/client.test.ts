/**
 * `findDatabaseBuild`: who says which build has the database.
 *
 * The worker does, because it can hold the files that the page is refused. The page answers only when
 * no worker can be used, and an error of a live worker is never replaced by the page's own answer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const worker = vi.hoisted(() => ({
  dead: false,
  findDatabaseBuild: vi.fn<() => Promise<'current' | 'former' | null>>(),
}));
const locateDatabase = vi.hoisted(() => vi.fn());

vi.mock('./rpc/worker-driver', () => {
  class FakeWorkerDatabaseDriver {
    readonly findDatabaseBuild = worker.findDatabaseBuild;
    readonly close = vi.fn(async () => {});
    get isUnavailable() {
      return worker.dead;
    }
  }
  return { WorkerDatabaseDriver: FakeWorkerDatabaseDriver };
});
vi.mock('./db-storage', async (original) => ({
  ...(await original<typeof import('./db-storage')>()),
  locateDatabase,
}));

import { disposeDatabase, findDatabaseBuild } from './client';

beforeEach(async () => {
  vi.clearAllMocks();
  worker.dead = false;
  await disposeDatabase();
  locateDatabase.mockResolvedValue({ build: 'current' });
});

describe('findDatabaseBuild', () => {
  it('gives the answer of the worker, and does not look for itself', async () => {
    worker.findDatabaseBuild.mockResolvedValue('former');
    expect(await findDatabaseBuild()).toBe('former');
    expect(locateDatabase).not.toHaveBeenCalled();
  });

  it('reports the error of a worker that is alive, instead of the answer of the page', async () => {
    // The page can be refused the files that this worker holds, and would then name the wrong build.
    worker.findDatabaseBuild.mockRejectedValue(new Error('the store cannot be read'));
    await expect(findDatabaseBuild()).rejects.toThrow('the store cannot be read');
    expect(locateDatabase).not.toHaveBeenCalled();
  });

  it.each([
    [{ build: 'former' }, 'former'],
    [null, null],
  ])('looks for itself when the worker died during the request: %j', async (found, expected) => {
    worker.findDatabaseBuild.mockImplementation(async () => {
      worker.dead = true;
      throw new Error('The database worker stopped.');
    });
    locateDatabase.mockResolvedValue(found);
    expect(await findDatabaseBuild()).toBe(expected);
  });
});
