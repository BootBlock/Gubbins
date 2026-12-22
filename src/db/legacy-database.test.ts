// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../test/simulated-opfs';
import * as legacy from './legacy-database';
import { detectDbStorageLayout, hasUnadoptedDatabase, locateDatabase } from './db-storage';

function stubOpfs(files: Record<string, string>, move: MoveSupport = 'every-form'): SimulatedOpfs {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  return opfs.install();
}

/** `directory-and-name` is Safari. There a move to a name alone throws. */
const MOVES = ['every-form', 'directory-and-name', 'onto-nothing', 'refused', 'none'] as const;

/** Each of them acts on the database that the caller located. */
const adoptLegacyDatabaseFile = async () => legacy.adoptLegacyDatabaseFile(await locateDatabase());
const checkLegacyDatabaseFile = async () => legacy.checkLegacyDatabaseFile(await locateDatabase());
/** What a start does with the files before it opens the database. */
const start = async () => legacy.settlePlainDatabase(await locateDatabase());

afterEach(() => vi.unstubAllGlobals());

describe('adoptLegacyDatabaseFile', () => {
  it.each(MOVES)('renames the database and its journal (move: %s)', async (move) => {
    const opfs = stubOpfs({ 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' }, move);

    await adoptLegacyDatabaseFile();

    expect(opfs.texts()).toEqual({
      'itemgubbins.sqlite3': 'data',
      'itemgubbins.sqlite3-journal': 'log',
    });
  });

  it('never replaces a database this build already has', async () => {
    const files = { 'gubbins.sqlite3': 'old', 'itemgubbins.sqlite3': 'current' };
    const opfs = stubOpfs(files);

    await adoptLegacyDatabaseFile();

    expect(opfs.texts()).toEqual(files);
  });

  it.each(MOVES)('replaces the empty file a failed create leaves behind (move: %s)', async (move) => {
    const opfs = stubOpfs({ 'gubbins.sqlite3': 'data', 'itemgubbins.sqlite3': '' }, move);

    await adoptLegacyDatabaseFile();

    expect(opfs.texts()).toEqual({ 'itemgubbins.sqlite3': 'data' });
  });

  it('does nothing on a device that never had the old build', async () => {
    const opfs = stubOpfs({});
    await adoptLegacyDatabaseFile();
    expect(opfs.texts()).toEqual({});
  });

  /** Every change that a full adoption makes, in order: each is a place where the tab can be closed. */
  async function changesOf(files: Record<string, string>, move: MoveSupport): Promise<string[]> {
    const opfs = stubOpfs(files, move);
    await adoptLegacyDatabaseFile();
    return opfs.log;
  }

  it.each(['every-form', 'none'] as const)(
    'loses nothing wherever it is interrupted, and finishes on the next boot (move: %s)',
    async (move) => {
      const files = { 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' };
      const changes = await changesOf(files, move);
      expect(changes.length).toBeGreaterThan(2);

      for (const [at] of changes.entries()) {
        const opfs = stubOpfs(files, move);
        let count = 0;
        opfs.failBefore = () => count++ >= at;
        await adoptLegacyDatabaseFile().catch(() => {});

        const resumed = opfs.clone().install();
        await start();

        // An old file that stayed would be used by an old copy of the app, and hidden from this one.
        const { 'gubbins.sqlite3-journal': _, ...stored } = resumed.texts();
        expect(stored).toEqual({ 'itemgubbins.sqlite3': 'data', 'itemgubbins.sqlite3-journal': 'log' });
      }
    },
  );

  it('leaves one database, the old one, when something holds it after the copy', async () => {
    const files = { 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' };
    const opfs = stubOpfs(files, 'none');
    opfs.failBefore = (operation) => operation === 'remove gubbins.sqlite3';
    await expect(adoptLegacyDatabaseFile()).rejects.toThrow(/interrupted/);
    // A second database would hide every change that the old build still makes to its own.
    expect(opfs.texts()).toEqual(files);
    expect(await hasUnadoptedDatabase()).toBe(true);
  });

  it.each([
    ['', ['gubbins.sqlite3']],
    [', and nothing can say whose the database is', ['gubbins.sqlite3', 'itemgubbins.sqlite3']],
  ])('keeps the journal of the copy when the old file can be neither removed nor read%s', async (_, lost) => {
    // The copy is then the only database that can be opened, and without its journal it may be torn.
    const opfs = stubOpfs({ 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' }, 'none');
    opfs.failBefore = (operation) => {
      if (operation === 'remove gubbins.sqlite3') for (const name of lost) opfs.unreadable.add(name);
      return operation === 'remove gubbins.sqlite3';
    };
    await expect(adoptLegacyDatabaseFile()).rejects.toThrow(/interrupted/);
    expect(opfs.texts()).toMatchObject({
      'itemgubbins.sqlite3': 'data',
      'itemgubbins.sqlite3-journal': 'log',
    });
  });

  it.each([
    ['ended cleanly', {}],
    ['was cut off too', { 'gubbins.sqlite3-journal': 'newer log' }],
  ])('never puts a stale journal beside a database the old build used since (it %s)', async (_, journal) => {
    // An earlier attempt copied the journal and was then interrupted. The old build applied its own
    // journal and carried on, so the copy describes a database that no longer exists.
    const opfs = stubOpfs({
      'gubbins.sqlite3': 'newer data',
      'itemgubbins.sqlite3-journal': 'stale log',
      ...journal,
    });

    await adoptLegacyDatabaseFile();

    const expected =
      'gubbins.sqlite3-journal' in journal ? { 'itemgubbins.sqlite3-journal': 'newer log' } : {};
    expect(opfs.texts()).toEqual({ 'itemgubbins.sqlite3': 'newer data', ...expected });
  });
});

describe('removeAdoptedOriginal', () => {
  const copied = { 'gubbins.sqlite3': 'data', 'itemgubbins.sqlite3': 'data' };

  it.each([
    ['its content differs', { ...copied, 'gubbins.sqlite3': 'date' }],
    ['its size differs', { ...copied, 'gubbins.sqlite3': 'data and more' }],
    ['its journal differs', { ...copied, 'gubbins.sqlite3-journal': 'log' }],
  ])('leaves an old database that is not only the original: %s', async (_, files) => {
    const opfs = stubOpfs(files);
    await start();
    expect(opfs.texts()).toEqual(files);
  });

  it('leaves an old database that differs only after the part that is compared first', async () => {
    const large = 'x'.repeat(4 * 1024 * 1024);
    const opfs = stubOpfs({ 'gubbins.sqlite3': `${large}a`, 'itemgubbins.sqlite3': `${large}b` });
    await start();
    expect(opfs.has('gubbins.sqlite3')).toBe(true);

    opfs.write('gubbins.sqlite3', `${large}b`);
    await start();
    expect(opfs.has('gubbins.sqlite3')).toBe(false);
  });

  it('stops the start when the original cannot be removed, so that the copy is not used', async () => {
    const opfs = stubOpfs(copied);
    opfs.failBefore = (operation) => operation === 'remove gubbins.sqlite3';
    await expect(start()).rejects.toThrow(/interrupted/);
  });

  it('does not stop the start when the old database cannot be read', async () => {
    const opfs = stubOpfs(copied);
    const found = await locateDatabase();
    opfs.unreadable.add('gubbins.sqlite3');
    await legacy.removeAdoptedOriginal(found!);
    expect(opfs.texts()).toEqual(copied);
  });
});

describe('detectDbStorageLayout', () => {
  it('counts a database under the old name as this origin’s database', async () => {
    // Otherwise a browser without isolation would open an empty fallback database beside it.
    stubOpfs({ 'gubbins.sqlite3': 'data' });
    expect(await detectDbStorageLayout()).toBe('opfs');
    // And Safe Mode, which copies this file before a restore, would find nothing to lose.
    expect(await (await (await locateDatabase())?.read())?.file.text()).toBe('data');
  });

  it('reports storage that does not open for a moment, instead of calling it empty', async () => {
    // Otherwise a restore would find no database to copy first, and then replace the one that is there.
    stubOpfs({ 'itemgubbins.sqlite3': 'data' });
    vi.spyOn(navigator.storage, 'getDirectory').mockRejectedValue(new DOMException('', 'UnknownError'));
    await expect(locateDatabase()).rejects.toMatchObject({ name: 'UnknownError' });
    await expect(detectDbStorageLayout()).rejects.toMatchObject({ name: 'UnknownError' });
    await expect(hasUnadoptedDatabase()).rejects.toMatchObject({ name: 'UnknownError' });
  });

  it('never takes storage that fails once for a pool of this build that is in use', async () => {
    // Otherwise the old database is not adopted, and an empty one opens beside it.
    stubOpfs({ 'gubbins.sqlite3': 'data' });
    const getDirectory = navigator.storage.getDirectory.bind(navigator.storage);
    const calls = vi.spyOn(navigator.storage, 'getDirectory');
    await locateDatabase();
    const lookups = calls.mock.calls.length;
    expect(lookups).toBeGreaterThan(2);

    for (let failing = 1; failing <= lookups; failing += 1) {
      let call = 0;
      calls.mockImplementation(async () => {
        call += 1;
        if (call === failing) throw new DOMException('', 'UnknownError');
        return getDirectory();
      });
      await expect(locateDatabase()).rejects.toMatchObject({ name: 'UnknownError' });
    }
  });

  it.each([
    ['one of its files cannot be read', 'slot', (opfs: SimulatedOpfs) => opfs.unreadable.add('slot')],
    ['its files cannot be listed', 'slot', (opfs: SimulatedOpfs) => opfs.unlistable.add('.opaque')],
    ['its directory of files is not one', '', () => {}],
  ])(
    'does not say whose the database is when a pool of this build was found and %s',
    async (_, slot, fail) => {
      // It may hold the database, so the old one beside it must not be adopted over it.
      const opaque = `.itemgubbins-sahpool/.opaque${slot && `/${slot}`}`;
      const opfs = stubOpfs({ 'gubbins.sqlite3': 'data', [opaque]: 'held' });
      fail(opfs);
      const found = await locateDatabase();
      expect(found).toMatchObject({ build: 'unknown', store: 'sahpool' });
      await expect(hasUnadoptedDatabase()).rejects.toThrow(/cannot be read/);
      await expect(found!.read()).rejects.toMatchObject({ name: 'PoolUnreadableError' });
    },
  );

  it('reports a store it cannot look up, instead of calling it absent', async () => {
    const opfs = stubOpfs({ '.gubbins-sahpool': 'not a directory' });
    await expect(detectDbStorageLayout()).rejects.toMatchObject({ name: 'TypeMismatchError' });
    expect(opfs.has('.gubbins-sahpool')).toBe(true);
  });
});

describe('checkLegacyDatabaseFile', () => {
  const files = { 'gubbins.sqlite3': 'data', 'gubbins.sqlite3-journal': 'log' };

  it.each(Object.keys(files))(
    'refuses while something else has %s open, and changes nothing',
    async (name) => {
      const opfs = stubOpfs(files);
      const root = await navigator.storage.getDirectory();
      const held = await (await root.getFileHandle(name)).createSyncAccessHandle();
      await expect(checkLegacyDatabaseFile()).rejects.toThrow(/in use/);

      held.close();
      await checkLegacyDatabaseFile();
      expect(opfs.texts()).toEqual(files);
      // And it holds nothing open itself.
      await adoptLegacyDatabaseFile();
      expect(opfs.has('gubbins.sqlite3')).toBe(false);
    },
  );

  it('has nothing to refuse once this build has a database', async () => {
    const opfs = stubOpfs({ ...files, 'itemgubbins.sqlite3': 'current' });
    opfs.unopenable.add('gubbins.sqlite3');
    await checkLegacyDatabaseFile();
  });
});

it.each([
  ['only the old build has one', { 'gubbins.sqlite3': 'data' }, true],
  ['both have one', { 'gubbins.sqlite3': 'data', 'itemgubbins.sqlite3': 'current' }, false],
  ['only this build has one', { 'itemgubbins.sqlite3': 'current' }, false],
  ['the only file is empty', { 'gubbins.sqlite3': '' }, false],
])('says whether a database is still the old build’s when %s', async (_, files, expected) => {
  stubOpfs(files);
  expect(await hasUnadoptedDatabase()).toBe(expected);
});
