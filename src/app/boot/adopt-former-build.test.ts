// @vitest-environment node
/** The whole adoption over one simulated file system, with the worker's part replaced by its file moves. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { adoptLegacyDatabaseFile, checkLegacyDatabaseFile } from '@/db/legacy-database';
import { openAdoptedDatabase } from './adopt-former-build';

const checkLegacyAdoption = vi.fn();
const bootDatabase = vi.fn();
vi.mock('@/db/client', () => ({
  checkLegacyAdoption: () => checkLegacyAdoption(),
  bootDatabase: () => bootDatabase(),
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

beforeEach(() => {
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
      if (!stored.has(key) && stored.size >= room) throw new DOMException('Full.', 'QuotaExceededError');
      stored.set(key, value);
    },
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  checkLegacyAdoption.mockReset().mockImplementation(() => checkLegacyDatabaseFile());
  bootDatabase.mockReset().mockImplementation(async () => {
    await adoptLegacyDatabaseFile();
    return BOOTED;
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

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
    expect([...stored.keys()].filter((key) => key.startsWith('gubbins:'))).toEqual([]);
  });

  it('gives everything back when the database cannot be adopted', async () => {
    const opfs = install(OLD_APP);
    bootDatabase.mockRejectedValue(new Error('the device is full'));
    await expect(openAdoptedDatabase()).rejects.toThrow('the device is full');
    expect(opfs.texts()).toEqual(OLD_APP);
    expect(stored.get('gubbins:db-presence')).toBe('old');
    expect(stored.get('gubbins:last-orphan-sweep')).toBe('1');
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

  it('never takes a photo that an old copy of the app adds later, wherever the tab was closed', async () => {
    const dry = install(OLD_APP);
    const saved = new Map(stored);
    await openAdoptedDatabase();
    const steps = dry.log.length;
    expect(steps).toBeGreaterThan(4);

    for (let at = 0; at <= steps; at += 1) {
      stored = new Map(saved);
      const opfs = install(OLD_APP);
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
      const isItsOwn = !files.has('gubbins.sqlite3');
      files.write('images/later.webp', 'L');
      await openAdoptedDatabase();
      // A tab closed at the end can leave this. SQLite deletes a journal that has no database.
      files.root.entries.delete('gubbins.sqlite3-journal');
      expect(files.texts(), `closed before change ${at}`).toEqual({
        ...ADOPTED,
        [isItsOwn ? 'images/later.webp' : 'itemgubbins-images/later.webp']: 'L',
      });
    }
  });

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
    opfs.failBefore = (operation) => operation === 'move a.webp -> a.webp' || operation === 'write a.webp';
    expect((await openAdoptedDatabase()).unmovedPhotos).toEqual(new Set(['a.webp']));
    expect(Number(stored.get('gubbins:last-orphan-sweep'))).toBeGreaterThan(Date.now());
  });
});
