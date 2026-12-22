// @vitest-environment node
/**
 * A restore into the plain store, by the page and by a worker that starts at the same moment.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, simulatedLocks, type MoveSupport } from '../test/simulated-opfs';
import { finishPlainRestore, locateDatabase, withRestoreLock, writePlainDatabaseFile } from './db-storage';

/** A database, as far as its first bytes say. */
const database = (content: string) => new TextEncoder().encode(`SQLite format 3\0${content}`);
/** The file that stands in for the lock. It stays. */
const LOCK = 'itemgubbins.sqlite3.lock';
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function stubOpfs(move: MoveSupport, extra?: Record<string, unknown>) {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  opfs.write('itemgubbins.sqlite3', database('previous'));
  opfs.write('itemgubbins.sqlite3-journal', 'log');
  return opfs.install(extra);
}

/** What the page does to restore a plain file. */
const restore = (bytes: Uint8Array) => withRestoreLock(() => writePlainDatabaseFile(bytes));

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
        const [first, second] = [() => restore(database('restored')), finish];
        const order = offset < 0 ? [second, first] : [first, second];
        const one = order[0]();
        for (let tick = 0; tick < Math.abs(offset); tick += 1) await Promise.resolve();
        const results = await Promise.all([one, order[1]()]);
        const written = results[offset < 0 ? 1 : 0];

        expect(written.staleSidecar, `offset ${offset}`).toBeNull();
        expect(opfs.texts(), `offset ${offset}`).toEqual({
          'itemgubbins.sqlite3': text(database('restored')),
          [LOCK]: '',
        });
      }
    },
  );

  it('works without the lock when the browser refuses it, and does the work once', async () => {
    const refused = () => Promise.reject(new DOMException('Denied.', 'SecurityError'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const opfs = stubOpfs('every-form', { locks: { request: refused } });
    expect(await restore(database('restored'))).toMatchObject({ staleSidecar: null });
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
    const prototype = Object.getPrototypeOf(lock);
    const real = Object.getOwnPropertyDescriptor(prototype, 'createSyncAccessHandle')!;
    Object.defineProperty(prototype, 'createSyncAccessHandle', { value: undefined, configurable: true });
    try {
      const before = opfs.texts();
      const written = restore(database('restored'));
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(opfs.texts()).toEqual(before);
      held.close();
      expect(await written).toMatchObject({ staleSidecar: null });
      expect(opfs.texts()['itemgubbins.sqlite3']).toBe(text(database('restored')));
      // It let go of the file, for the next one.
      await expect(withRestoreLock(async () => 'done')).resolves.toBe('done');
    } finally {
      Object.defineProperty(prototype, 'createSyncAccessHandle', real);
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
    expect(await restore(database('restored'))).toMatchObject({ staleSidecar: null });
    vi.restoreAllMocks();
    expect(opfs.texts()).toEqual({ 'itemgubbins.sqlite3': text(database('restored')), [LOCK]: '' });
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

    const result = await restore(database('restored'));
    expect(result).toMatchObject({ staleSidecar: 'itemgubbins.sqlite3', cause: { name: 'UnknownError' } });

    vi.restoreAllMocks();
    expect(text(new Uint8Array(await (await (await locateDatabase())!.read()).file.arrayBuffer()))).toBe(
      text(database('restored')),
    );
  });

  it('rejects, and keeps the previous database and its journal, when the new one cannot be stored', async () => {
    const opfs = stubOpfs('every-form');
    opfs.failBefore = (operation) => operation === 'write itemgubbins.sqlite3.restored';
    await expect(restore(database('restored'))).rejects.toThrow(/interrupted/);
    expect(opfs.texts()).toEqual({
      'itemgubbins.sqlite3': text(database('previous')),
      'itemgubbins.sqlite3-journal': 'log',
      [LOCK]: '',
    });
  });
});

describe('withRestoreLock', () => {
  const refuse = () => Promise.reject(new DOMException('Denied.', 'SecurityError'));
  const noLock = { locks: undefined };

  /** Work that goes on until it is told to stop, and that counts how much of it runs at one time. */
  function work() {
    let running = 0;
    let most = 0;
    const each = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      running -= 1;
    };
    return { each, most: () => most };
  }

  /** Wait a short time where the code waits long. */
  function hurry() {
    const { setTimeout: wait } = globalThis;
    vi.stubGlobal('setTimeout', (done: () => void, delay = 0) => wait(done, Math.min(delay, 1)));
  }

  /** A page has no sync access handles. */
  async function asPage() {
    const root = await navigator.storage.getDirectory();
    const prototype = Object.getPrototypeOf(await root.getFileHandle(LOCK, { create: true }));
    const real = Object.getOwnPropertyDescriptor(prototype, 'createSyncAccessHandle')!;
    Object.defineProperty(prototype, 'createSyncAccessHandle', { value: undefined, configurable: true });
    return () => Object.defineProperty(prototype, 'createSyncAccessHandle', real);
  }

  beforeEach(() => void vi.spyOn(console, 'warn').mockImplementation(() => {}));
  afterEach(() => vi.restoreAllMocks());

  it.each(['the first', 'the second'])('excludes a tab that was refused the lock: %s', async (refused) => {
    const locks = simulatedLocks();
    let requests = 0;
    const request: typeof locks.request = (name, run) =>
      (++requests === 1) === (refused === 'the first') ? refuse() : locks.request(name, run);
    stubOpfs('every-form', { locks: { request } });
    const { each, most } = work();
    await Promise.all([withRestoreLock(each), withRestoreLock(each)]);
    expect(requests).toBe(2);
    expect(most()).toBe(1);
  });

  it.each(['NoModificationAllowedError', 'InvalidStateError'])(
    'lets one page at a time work where the browser gives no lock, and says %s',
    async (name) => {
      const opfs = stubOpfs('every-form', noLock);
      opfs.inUseError = name;
      const asWorker = await asPage();
      try {
        const { each, most } = work();
        await Promise.all([withRestoreLock(each), withRestoreLock(each)]);
        expect(most()).toBe(1);
      } finally {
        asWorker();
      }
    },
  );

  it.each([
    ['gives a lock', {}],
    ['gives no lock', noLock],
  ])('is free again after work that failed, where the browser %s', async (_, extra) => {
    stubOpfs('every-form', extra);
    await expect(withRestoreLock(() => Promise.reject(new Error('it failed')))).rejects.toThrow('it failed');
    hurry();
    await expect(withRestoreLock(async () => 'done')).resolves.toBe('done');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('never keeps out the tab that has the lock when the browser does not let go of the file', async () => {
    stubOpfs('every-form');
    const root = await navigator.storage.getDirectory();
    await (await root.getFileHandle(LOCK, { create: true })).createSyncAccessHandle();
    hurry();
    await expect(withRestoreLock(async () => 'done')).resolves.toBe('done');
  });

  it('gives the result of the work when the file cannot be closed', async () => {
    stubOpfs('every-form');
    const root = await navigator.storage.getDirectory();
    const prototype = Object.getPrototypeOf(await root.getFileHandle(LOCK, { create: true }));
    vi.spyOn(prototype, 'createSyncAccessHandle').mockResolvedValue({
      close: () => {
        throw new DOMException('', 'UnknownError');
      },
    });
    await expect(withRestoreLock(async () => 'done')).resolves.toBe('done');
  });
});
