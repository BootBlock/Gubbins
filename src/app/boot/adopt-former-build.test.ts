// @vitest-environment node
/** The whole adoption over one simulated file system, with the worker's part replaced by its file moves. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { locateDatabase, type StartPlan } from '@/db/db-storage';
import { checkLegacyDatabaseFile, settlePlainDatabase } from '@/db/legacy-database';
import { DbError } from '@/db/errors';
import { recordFormerPhotos } from '@/features/images/image-directories';
import { readAllImages, readImageBlob } from '@/features/images/opfs-images';
import { OWN_DATABASE_KEY } from '@/lib/former-name';
import { openAdoptedDatabase } from './adopt-former-build';

const checkLegacyAdoption = vi.fn();
const bootDatabase = vi.fn();
const findDatabaseBuild = vi.fn();
/** The photos that the database names. */
const listStoredPhotoPaths = vi.fn<() => Promise<string[]>>();
vi.mock('@/db/client', () => ({
  checkLegacyAdoption: (...given: unknown[]) => checkLegacyAdoption(...given),
  bootDatabase: (...given: unknown[]) => bootDatabase(...given),
  findDatabaseBuild: () => findDatabaseBuild(),
  listStoredPhotoPaths: () => listStoredPhotoPaths(),
}));

const BOOTED = { driver: {}, migration: { from: 1, to: 1, applied: [] } };
const OLD_APP = {
  'gubbins.sqlite3': 'data',
  'gubbins.sqlite3-journal': 'log',
  'images/a.webp': 'A',
  'images/b.webp': 'B',
};
const ADOPTED = {
  'itemgubbins.sqlite3': 'data',
  'itemgubbins.sqlite3-journal': 'log',
  'itemgubbins-images/a.webp': 'A',
  'itemgubbins-images/b.webp': 'B',
};

let stored: Map<string, string>;
/** Set to make a write to `localStorage` fail while it has this many entries or more. */
let room: number;
/** Called before each change to `localStorage`. */
let beforeStoring: () => void;

beforeEach(() => {
  beforeStoring = () => {};
  stored = new Map([
    ['gubbins:db-presence', 'old'],
    ['itemgubbins:db-presence', 'old'],
    ['gubbins:last-orphan-sweep', '1'],
    ['itemgubbins:last-orphan-sweep', '1'],
  ]);
  room = Infinity;
  vi.stubGlobal('localStorage', {
    get length() {
      return stored.size;
    },
    key: (index: number) => [...stored.keys()][index] ?? null,
    getItem: (key: string) => stored.get(key) ?? null,
    setItem(key: string, value: string) {
      beforeStoring();
      if (!stored.has(key) && stored.size >= room) throw new DOMException('Full.', 'QuotaExceededError');
      stored.set(key, value);
    },
    removeItem(key: string) {
      beforeStoring();
      stored.delete(key);
    },
  });
  // Forget what an earlier test could not record.
  recordFormerPhotos('all');
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  findDatabaseBuild.mockReset().mockImplementation(async () => (await locateDatabase())?.build ?? null);
  listStoredPhotoPaths.mockReset().mockResolvedValue(['images/a.webp', 'images/b.webp']);
  checkLegacyAdoption.mockReset().mockImplementation(async (hadDatabase: boolean) => {
    const found = await locateDatabase();
    if (found?.build === 'former' && hadDatabase) return 'lost';
    await checkLegacyDatabaseFile(found);
    return found?.build ?? null;
  });
  bootDatabase.mockReset().mockImplementation(async (plan: StartPlan) => {
    if (plan !== 'lost') await adoptDatabase();
    return BOOTED;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** What the worker does with the database file before it opens it. */
const adoptDatabase = async () => settlePlainDatabase(await locateDatabase());

const HOLD = 'gubbins:last-orphan-sweep';
const RECORD = 'itemgubbins:former-images-adopted';
const isHeld = () => Number(stored.get(HOLD)) > Date.now();
/** Neither a move nor a copy of this photo succeeds. */
const cannotMove = (name: string) => (operation: string) =>
  operation === `move ${name} -> ${name}` || operation === `write ${name}`;

function install(files: Record<string, string>): SimulatedOpfs {
  const opfs = new SimulatedOpfs();
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  return opfs.install();
}

describe('openAdoptedDatabase', () => {
  it('adopts the photos and the database together', async () => {
    const opfs = install(OLD_APP);
    expect(await openAdoptedDatabase()).toEqual({ result: BOOTED, unmovedPhotos: new Set() });
    expect(opfs.texts()).toEqual(ADOPTED);
    expect(opfs.has('images')).toBe(false);
    expect([...stored.keys()].filter((key) => key.startsWith('gubbins:'))).toEqual([]);
  });

  it('gives everything back when the database cannot be adopted', async () => {
    const opfs = install(OLD_APP);
    bootDatabase.mockRejectedValue(new Error('the device is full'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(opfs.texts()).toEqual(OLD_APP);
    expect(opfs.has('itemgubbins-images')).toBe(false);
    expect(stored.get('gubbins:db-presence')).toBe('old');
    expect(stored.get('gubbins:last-orphan-sweep')).toBe('1');
  });

  it('gives everything back when the device has no room for a directory any more', async () => {
    const opfs = install(OLD_APP);
    bootDatabase.mockImplementation(async () => {
      opfs.uncreatable.add('images');
      throw new Error('the device is full');
    });
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(opfs.texts()).toEqual(OLD_APP);
  });

  it('gives everything back too when this build had the database before, and only its name was undone', async () => {
    const opfs = install({ 'gubbins.sqlite3': 'data', 'itemgubbins-images/a.webp': 'A' });
    stored.set(OWN_DATABASE_KEY, '1');
    checkLegacyAdoption.mockResolvedValue('former');
    bootDatabase.mockRejectedValue(new Error('the device is full'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(opfs.texts()).toEqual({ 'gubbins.sqlite3': 'data', 'images/a.webp': 'A' });
  });

  it('takes back the marker of the old build before its database moves, but only once it is copied', async () => {
    const seen: (string | undefined)[] = [];
    bootDatabase.mockImplementation(() => {
      seen.push(stored.get('gubbins:db-presence'));
      return Promise.reject(new Error('the migration failed'));
    });
    install(OLD_APP);
    await expect(openAdoptedDatabase()).rejects.toThrow('the migration failed');
    stored.delete('itemgubbins:db-presence');
    await expect(openAdoptedDatabase()).rejects.toThrow('the migration failed');
    // Without its database, an old copy of the app would take the marker for proof of a loss.
    expect(seen).toEqual([undefined, 'old']);
  });

  it('leaves the marker of an old copy of the app that has a database of its own', async () => {
    install({ ...ADOPTED, 'gubbins.sqlite3': 'its own' });
    bootDatabase.mockRejectedValue(new Error('locked'));
    await expect(openAdoptedDatabase()).rejects.toThrow('locked');
    expect(stored.get('gubbins:db-presence')).toBe('old');
    expect(stored.has('gubbins:last-orphan-sweep')).toBe(true);
  });

  it('gives back the photos of an earlier, interrupted start when the check now fails', async () => {
    const opfs = install(OLD_APP);
    // The tab closes when the photos have moved and the database has not.
    bootDatabase.mockImplementation(() => new Promise(() => {}));
    void openAdoptedDatabase();
    await vi.waitFor(() => expect(bootDatabase).toHaveBeenCalled());
    expect(opfs.texts()).toHaveProperty(['itemgubbins-images/a.webp']);

    const next = opfs.clone().install();
    checkLegacyAdoption.mockRejectedValue(new Error('in use'));
    await expect(openAdoptedDatabase()).rejects.toThrow('in use');
    expect(next.texts()).toEqual(OLD_APP);
  });

  it('keeps the photos of this build when its own database does not open', async () => {
    const files = { ...ADOPTED, 'images/typed-in-the-old-app.webp': 'T' };
    const opfs = install(files);
    stored.set('itemgubbins:former-images-adopted', '[]');
    bootDatabase.mockRejectedValue(new Error('the migration failed'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the migration failed');
    expect(opfs.texts()).toEqual(files);
  });

  it.each(['every-form', 'none'] as const)(
    'never takes a photo that an old copy of the app adds later, wherever the tab was closed (move: %s)',
    async (move) => {
      const dry = install(OLD_APP);
      dry.move = move;
      const saved = new Map(stored);
      await openAdoptedDatabase();
      const steps = dry.log.length;
      expect(steps).toBeGreaterThan(4);

      for (let at = 0; at <= steps; at += 1) {
        stored = new Map(saved);
        const opfs = install(OLD_APP);
        opfs.move = move;
        let killed: { files: SimulatedOpfs; stored: Map<string, string> } | null = null;
        opfs.failBefore = () => {
          if (opfs.log.length === at) killed ??= { files: opfs.clone(), stored: new Map(stored) };
          return false;
        };
        await openAdoptedDatabase();
        const end = killed ?? { files: opfs.clone(), stored: new Map(stored) };
        const files: SimulatedOpfs = end.files.install();
        stored = end.stored;

        // The old app is used next. What it adds is its own only when the database is no longer there.
        const isItsOwn = files.has('itemgubbins.sqlite3') && files.texts()['itemgubbins.sqlite3'] !== '';
        files.write('images/later.webp', 'L');
        await openAdoptedDatabase();
        // A tab closed at the end can leave this. SQLite deletes a journal that has no database.
        files.root.entries.delete('gubbins.sqlite3-journal');
        expect(files.texts(), `closed before change ${at}`).toEqual({
          ...ADOPTED,
          [isItsOwn ? 'images/later.webp' : 'itemgubbins-images/later.webp']: 'L',
        });
      }
    },
  );

  it('records that the photos moved even when site data had no room until the old settings went', async () => {
    const opfs = install(OLD_APP);
    room = stored.size;
    await openAdoptedDatabase();
    opfs.write('images/later.webp', 'L');
    await openAdoptedDatabase();
    expect(opfs.texts()).toHaveProperty(['images/later.webp'], 'L');
  });

  it('reports the photos that did not move, and holds back the sweep of an old copy of the app', async () => {
    const opfs = install(OLD_APP);
    opfs.failBefore = cannotMove('a.webp');
    expect((await openAdoptedDatabase()).unmovedPhotos).toEqual(new Set(['a.webp']));
    expect(isHeld()).toBe(true);
  });

  it('holds the sweep back before the database moves, and keeps it so when the start then fails', async () => {
    const opfs = install(OLD_APP);
    opfs.failBefore = cannotMove('a.webp');
    let heldBefore = false;
    bootDatabase.mockImplementation(async () => {
      heldBefore = isHeld();
      await adoptDatabase();
      throw new Error('the migration failed');
    });
    await expect(openAdoptedDatabase()).rejects.toThrow('the migration failed');
    expect(heldBefore).toBe(true);
    expect(isHeld()).toBe(true);
    // The database is this build's now, so an old copy of the app must not take its marker for a loss.
    expect(stored.has('gubbins:db-presence')).toBe(false);
    expect(await (await readImageBlob('images/a.webp'))?.text()).toBe('A');
  });

  it.each([
    ['never moves', Infinity],
    ['moves at the second attempt', 1],
  ])('holds the sweep back at every moment that a photo is behind, when it %s', async (_, failures) => {
    // A tab can be closed at any of them, and an old copy of the app can be opened next.
    const opfs = install(OLD_APP);
    let moments = 0;
    const check = () => {
      const files = opfs.texts();
      if (!files['itemgubbins.sqlite3'] || !('images/a.webp' in files)) return;
      moments += 1;
      expect(isHeld()).toBe(true);
    };
    let attempts = 0;
    beforeStoring = check;
    opfs.failBefore = (operation) => {
      check();
      if (!cannotMove('a.webp')(operation)) return false;
      if (operation.startsWith('move')) attempts += 1;
      return attempts <= failures;
    };
    const { unmovedPhotos } = await openAdoptedDatabase();
    check();
    expect(moments).toBeGreaterThan(2);
    expect(unmovedPhotos).toEqual(new Set(failures === 1 ? [] : ['a.webp']));
    expect(stored.has(HOLD)).toBe(failures !== 1);
  });

  it('holds the sweep back again before a photo moves, when the old app erased that', async () => {
    const opfs = install({ ...ADOPTED, 'images/late.webp': 'L' });
    stored.set(RECORD, '["late.webp"]');
    stored.delete(HOLD);
    let held: boolean | undefined;
    opfs.failBefore = (operation) => {
      if (operation.startsWith('move')) held ??= isHeld();
      return false;
    };
    await openAdoptedDatabase();
    expect(held).toBe(true);
    expect(stored.has(HOLD)).toBe(false);
    expect(opfs.texts()).toHaveProperty(['itemgubbins-images/late.webp'], 'L');
  });

  it('gives the old app the time of its last sweep back when the last photo has moved', async () => {
    install({ ...ADOPTED, 'images/late.webp': 'L' });
    stored.set(RECORD, '["late.webp"]');
    stored.set('itemgubbins:former-name-adopted', '1');
    stored.set(HOLD, '7');
    await openAdoptedDatabase();
    expect(stored.get(HOLD)).toBe('7');
  });

  it.each([
    [OLD_APP, 'former'],
    [ADOPTED, 'current'],
    [{}, null],
  ] as const)('tells the worker what the check found: %#', async (files, build) => {
    install(files);
    await openAdoptedDatabase();
    expect(checkLegacyAdoption).toHaveBeenCalledExactlyOnceWith(false);
    expect(bootDatabase).toHaveBeenCalledExactlyOnceWith(build);
    // The start that adopts or makes a database says nothing yet. A power cut could still undo the new name.
    expect(stored.has(OWN_DATABASE_KEY)).toBe(build === 'current');
    await openAdoptedDatabase();
    await openAdoptedDatabase();
    // Here no database is made where there was none.
    expect(checkLegacyAdoption).toHaveBeenLastCalledWith(build !== null);
  });

  it.each(['opens', 'does not open'])(
    'takes and gives no photo when this build lost its database, and the new one %s',
    async (result) => {
      const files = { 'gubbins.sqlite3': 'its own', 'images/i.webp': 'I', 'itemgubbins-images/a.webp': 'A' };
      const opfs = install(files);
      stored.set('itemgubbins:former-name-adopted', '1');
      stored.set(OWN_DATABASE_KEY, '1');
      stored.set(RECORD, '[]');
      if (result === 'does not open') bootDatabase.mockRejectedValue(new Error('locked'));
      await openAdoptedDatabase().catch(() => {});
      expect(bootDatabase).toHaveBeenCalledExactlyOnceWith('lost');
      expect(opfs.texts()).toEqual(files);
      expect(stored.get('gubbins:db-presence')).toBe('old');
    },
  );

  it('gives the sweep back to the old build with its database, after a killed start too', async () => {
    const opfs = install(OLD_APP);
    opfs.failBefore = cannotMove('a.webp');
    bootDatabase.mockImplementation(() => new Promise(() => {}));
    void openAdoptedDatabase();
    await vi.waitFor(() => expect(bootDatabase).toHaveBeenCalled());
    expect(isHeld()).toBe(true);

    opfs.clone().install();
    bootDatabase.mockRejectedValue(new Error('the device is full'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(stored.has(HOLD)).toBe(false);
  });

  describe('when an earlier start recorded that every photo had moved, and stopped there', () => {
    /** The old app was used since, and `b.webp` is new. */
    const FILES = { 'gubbins.sqlite3': 'data', 'images/b.webp': 'B', 'itemgubbins-images/a.webp': 'A' };
    beforeEach(() => stored.set(RECORD, '[]'));

    it('still has the new photo after a start that cannot list the old directory', async () => {
      const opfs = install(FILES);
      opfs.unlistable.add('images');
      expect((await openAdoptedDatabase()).unmovedPhotos).toBe('all');
      expect(isHeld()).toBe(true);
      expect(await (await readImageBlob('images/b.webp'))?.text()).toBe('B');

      opfs.unlistable.clear();
      // The old app has a database of its own by now, and a photo in it.
      opfs.write('images/its-own.webp', 'I');
      expect((await openAdoptedDatabase()).unmovedPhotos).toEqual(new Set());
      expect(opfs.texts()).toEqual({
        'itemgubbins.sqlite3': 'data',
        'itemgubbins-images/a.webp': 'A',
        'itemgubbins-images/b.webp': 'B',
        'images/its-own.webp': 'I',
      });
    });

    it('changes nothing when nobody can say whose the database is', async () => {
      const opfs = install(FILES);
      checkLegacyAdoption.mockRejectedValue(new Error('storage does not answer'));
      findDatabaseBuild.mockRejectedValue(new Error('storage does not answer'));
      await expect(openAdoptedDatabase()).rejects.toThrow('storage does not answer');
      expect(opfs.texts()).toEqual(FILES);
      expect(bootDatabase).not.toHaveBeenCalled();
    });

    it('shows and backs up the new photo when it cannot move and site data is full', async () => {
      const opfs = install(FILES);
      opfs.failBefore = cannotMove('b.webp');
      room = 0;
      expect((await openAdoptedDatabase()).unmovedPhotos).toEqual(new Set(['b.webp']));
      expect(await (await readImageBlob('images/b.webp'))?.text()).toBe('B');
      expect((await readAllImages()).map(({ name }) => name).sort()).toEqual(['a.webp', 'b.webp']);
    });
  });

  it('never takes a photo of an old copy of the app when site data stays full', async () => {
    const opfs = install(OLD_APP);
    // The old settings were moved, not copied, so nothing gives their room back.
    stored = new Map([['itemgubbins:db-presence', 'old']]);
    room = 0;
    await openAdoptedDatabase();
    vi.resetModules();
    const nextTab = await import('./adopt-former-build');
    opfs.write('images/later.webp', 'L');
    await nextTab.openAdoptedDatabase();
    expect(opfs.texts()).toEqual({ ...ADOPTED, 'images/later.webp': 'L' });
  });

  it('starts when site data is full, but not while a photo stays behind without protection', async () => {
    const opfs = install(OLD_APP);
    opfs.failBefore = cannotMove('a.webp');
    stored = new Map([['itemgubbins:theme', 'dark']]);
    room = 0;
    await expect(openAdoptedDatabase()).rejects.toThrow(/photos/);
    expect(opfs.texts()).toEqual(OLD_APP);
    expect(bootDatabase).not.toHaveBeenCalled();

    opfs.failBefore = () => false;
    await openAdoptedDatabase();
    expect(opfs.texts()).toEqual(ADOPTED);
  });

  it('only copies the photos that its database names while the old database is still there', async () => {
    // The adoption failed, and the user restored a backup that knows only one of the photos.
    const files = { ...OLD_APP, 'itemgubbins.sqlite3': 'restored' };
    const opfs = install(files);
    listStoredPhotoPaths.mockResolvedValue(['images/a.webp']);
    expect((await openAdoptedDatabase()).unmovedPhotos).toEqual(new Set());
    expect(opfs.texts()).toEqual({ ...files, 'itemgubbins-images/a.webp': 'A' });
    expect((await readAllImages()).map(({ name }) => name)).toEqual(['a.webp']);
  });

  it('leaves the photos here when nobody can say whose the database is, and reports the real error', async () => {
    const opfs = install(OLD_APP);
    bootDatabase.mockRejectedValue(new Error('the device is full'));
    findDatabaseBuild.mockRejectedValue(new Error('storage does not answer'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(opfs.texts()).toMatchObject({
      'itemgubbins-images/a.webp': 'A',
      'itemgubbins-images/b.webp': 'B',
    });
  });

  it('gives nothing back while another tab is at work on the database', async () => {
    // That tab can be the one that takes all of it, and then a photo that goes back is lost to the app.
    const opfs = install(OLD_APP);
    bootDatabase.mockRejectedValue(new DbError('MULTI_TAB_LOCKED', 'busy'));
    await expect(openAdoptedDatabase()).rejects.toThrow('busy');
    const { 'itemgubbins-images/a.webp': a, 'itemgubbins-images/b.webp': b } = opfs.texts();
    expect([a, b]).toEqual(['A', 'B']);
    expect(stored.has('gubbins:db-presence')).toBe(false);

    // The next start goes on from there, whichever build has the database.
    bootDatabase.mockImplementation(async () => (await adoptDatabase(), BOOTED));
    await openAdoptedDatabase();
    expect(opfs.texts()).toEqual(ADOPTED);
  });

  it('moves no photo when the database cannot be adopted', async () => {
    const opfs = install(OLD_APP);
    checkLegacyAdoption.mockRejectedValue(new Error('in use'));
    await expect(openAdoptedDatabase()).rejects.toThrow('in use');
    expect(opfs.log).toEqual([]);
  });
});
