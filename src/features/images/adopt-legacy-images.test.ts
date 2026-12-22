// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../../test/simulated-opfs';
import { adoptLegacyImages, returnLegacyImages, settleFormerPhotos } from './adopt-legacy-images';
import { recordFormerPhotos } from './image-directories';
import { keepMovingPhotos, useUnmovedPhotosStore } from './unmoved-photos';
import {
  deleteImageFile,
  deleteImageFiles,
  imagesBytesOnDisk,
  listImageFilenames,
  readAllImages,
  readImageBlob,
  removeImagesDirectory,
  writeImageFiles,
} from './opfs-images';

/** The photos that the database names. */
const listStoredPhotoPaths = vi.fn<() => Promise<string[]>>();
vi.mock('@/db/client', () => ({ listStoredPhotoPaths: () => listStoredPhotoPaths() }));

/** `localStorage`, by key. */
let stored: Map<string, string>;
/** Set to make each write to it fail, as it does when the browser gives the app no more room. */
let full: boolean;

function stubOpfs(files: Record<string, string>, move: MoveSupport = 'every-form'): SimulatedOpfs {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  return opfs.install();
}

/** A start that adopts the database: before it moves, and after. */
async function adoptEverything() {
  await adoptLegacyImages();
  return await settleFormerPhotos();
}

beforeEach(() => {
  stored = new Map();
  full = false;
  recordFormerPhotos('all');
  listStoredPhotoPaths.mockReset().mockResolvedValue([]);
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem(key: string, value: string) {
      if (full) throw new DOMException('Full.', 'QuotaExceededError');
      stored.set(key, value);
    },
    removeItem: (key: string) => void stored.delete(key),
  });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('adoptLegacyImages', () => {
  it.each(['every-form', 'directory-and-name', 'none'] as const)(
    'takes the photos out of the shared directory, at the paths already stored (move: %s)',
    async (move) => {
      const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B' }, move);

      await adoptLegacyImages();

      expect(opfs.texts()).toEqual({ 'itemgubbins-images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
      // An old copy of the app sweeps this directory, so nothing of ours may stay in it.
      // On a full device it could not be made again, and the database has not moved yet.
      expect(opfs.has('images')).toBe(true);
      await settleFormerPhotos();
      expect(opfs.has('images')).toBe(false);
      expect(await (await readImageBlob('images/a.webp'))?.text()).toBe('A');
    },
  );

  it('moves the photos that it can, and tries the others again on the next start', async () => {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B', 'images/c.webp': 'C' }, 'none');
    opfs.failBefore = (operation) => operation === 'write b.webp';
    await adoptEverything();
    expect(Object.keys(opfs.texts())).toEqual(
      expect.arrayContaining(['images/b.webp', 'itemgubbins-images/a.webp', 'itemgubbins-images/c.webp']),
    );

    opfs.failBefore = () => false;
    await settleFormerPhotos();
    expect(opfs.texts()).toMatchObject({ 'itemgubbins-images/b.webp': 'B' });
    expect(opfs.has('images')).toBe(false);
  });

  it('takes every photo again while the database is still the old build’s, which may add some', async () => {
    const database = { 'gubbins.sqlite3': 'data' };
    stubOpfs({ ...database, 'images/a.webp': 'A' });
    await adoptLegacyImages(); // The tab is closed here, and the old build is used again.

    const opfs = stubOpfs({ ...database, 'images/added-since.webp': 'S' });
    await adoptLegacyImages();
    expect(opfs.texts()).toEqual({ ...database, 'itemgubbins-images/added-since.webp': 'S' });
  });

  it('takes nothing of an old copy of the app when the tab closed just after the database moved', async () => {
    stubOpfs({ 'gubbins.sqlite3': 'data', 'images/a.webp': 'A' });
    await adoptLegacyImages();

    const files = { 'itemgubbins.sqlite3': 'data', 'images/typed-in-the-old-app.webp': 'T' };
    const opfs = stubOpfs(files);
    await settleFormerPhotos();
    expect(opfs.texts()).toEqual(files);
  });

  it('leaves alone what an old copy of the app stores after the adoption', async () => {
    stubOpfs({ 'images/a.webp': 'A' });
    await adoptEverything();

    const opfs = stubOpfs({ 'images/typed-in-the-old-app.webp': 'T' });
    await settleFormerPhotos();
    expect(opfs.texts()).toEqual({ 'images/typed-in-the-old-app.webp': 'T' });
  });
});

describe('taking the photos that the database names, when no record says which they are', () => {
  it.each([undefined, '5', '"abc"', '{'])('takes those only (record: %s)', async (record) => {
    if (record) stored.set('itemgubbins:former-images-adopted', record);
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/not-ours.webp': 'N' });
    listStoredPhotoPaths.mockResolvedValue(['images/a.webp', 'images/on-another-device.webp']);
    expect(await settleFormerPhotos()).toEqual(new Set());
    expect(opfs.texts()).toEqual({ 'images/not-ours.webp': 'N', 'itemgubbins-images/a.webp': 'A' });
  });

  it('never offers the others to the sweep, which would delete them', async () => {
    stubOpfs({ 'images/not-ours.webp': 'N', 'itemgubbins-images/a.webp': 'A' });
    listStoredPhotoPaths.mockRejectedValue(new Error('busy'));
    expect(await settleFormerPhotos()).toBe('all');
    expect(await listImageFilenames()).toEqual(['a.webp']);
  });

  it('does not ask the database when there is nothing to take', async () => {
    stubOpfs({});
    expect(await settleFormerPhotos()).toEqual(new Set());
    expect(listStoredPhotoPaths).not.toHaveBeenCalled();
  });
});

it.each([
  ['the empty file here', { 'images/a.webp': 'A', 'itemgubbins-images/a.webp': '' }, adoptLegacyImages],
  ['the empty file there', { 'images/a.webp': '', 'itemgubbins-images/a.webp': 'A' }, returnLegacyImages],
])('a photo replaces %s, which a copy that was cut off left', async (_, files, move) => {
  const opfs = stubOpfs(files);
  await move();
  expect(Object.values(opfs.texts())).toEqual(['A']);
});

it('a backup has every photo when they move during it', async () => {
  // Every offset between the two, because each step of either can fall between two of the other.
  for (let offset = 0; offset < 60; offset += 1) {
    recordFormerPhotos(new Set(['a.webp', 'b.webp', 'c.webp']));
    stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B', 'images/c.webp': 'C' });
    const moving = settleFormerPhotos();
    for (let step = 0; step < offset; step += 1) await Promise.resolve();
    const [photos, shown] = await Promise.all([readAllImages(), readImageBlob('images/c.webp'), moving]);
    expect(photos.map(({ name }) => name).sort(), `offset ${offset}`).toEqual(['a.webp', 'b.webp', 'c.webp']);
    expect(await shown?.text(), `offset ${offset}`).toBe('C');
  }
});

describe('giving the photos back to a build that keeps its database', () => {
  it.each(['every-form', 'none'] as const)('returns every photo (move: %s)', async (move) => {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B' }, move);
    await adoptLegacyImages();
    await returnLegacyImages();
    expect(opfs.texts()).toEqual({ 'images/a.webp': 'A', 'images/b.webp': 'B' });
  });

  it('never puts the empty file of a tab that was closed in a copy over the photo', async () => {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'itemgubbins-images/a.webp': '' }, 'none');
    await returnLegacyImages();
    expect(opfs.texts()).toEqual({ 'images/a.webp': 'A' });
  });

  it('returns them after a stop between the photos and the database, and counts them as ours', async () => {
    const opfs = stubOpfs({ 'gubbins.sqlite3': 'data', 'images/a.webp': 'A' });
    await adoptLegacyImages();
    await returnLegacyImages(); // This start knows nothing of the one before.
    expect(opfs.texts()).toEqual({ 'gubbins.sqlite3': 'data', 'images/a.webp': 'A' });
    expect((await readAllImages()).map(({ name }) => name)).toEqual(['a.webp']);
  });
});

describe('a photo that could not be moved', () => {
  /** `b.webp` stays in the old directory. */
  async function leaveOneBehind(): Promise<SimulatedOpfs> {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'BB' }, 'none');
    opfs.failBefore = (operation) => operation === 'write b.webp';
    await adoptEverything();
    opfs.failBefore = () => false;
    // An old copy of the app is then opened, and the user adds a photo in it.
    opfs.write('images/typed-in-the-old-app.webp', 'T');
    return opfs;
  }

  it('is still shown, listed, measured and backed up, without the photos of an old copy of the app', async () => {
    await leaveOneBehind();
    expect(await (await readImageBlob('images/b.webp'))?.text()).toBe('BB');
    expect((await listImageFilenames())?.sort()).toEqual(['a.webp', 'b.webp']);
    expect(await imagesBytesOnDisk()).toBe(3);
    const backedUp = (await readAllImages()).map(({ name, bytes }) => [
      name,
      new TextDecoder().decode(bytes),
    ]);
    expect(Object.fromEntries(backedUp)).toEqual({ 'a.webp': 'A', 'b.webp': 'BB' });
    expect(await readImageBlob('images/typed-in-the-old-app.webp')).toBeUndefined();
  });

  it.each([
    ['one at a time', async (paths: string[]) => void (await Promise.all(paths.map(deleteImageFile)))],
    ['together', deleteImageFiles],
  ])('is deleted wherever it is, %s, and an old copy of the app keeps its own', async (_, erase) => {
    const opfs = await leaveOneBehind();
    await erase(['images/a.webp', 'images/b.webp', 'images/typed-in-the-old-app.webp']);
    expect(opfs.texts()).toEqual({ 'images/typed-in-the-old-app.webp': 'T' });
  });

  it('gives way to the same photo from a restored backup, now and after the next start', async () => {
    const opfs = await leaveOneBehind();
    await writeImageFiles([{ name: 'b.webp', bytes: new TextEncoder().encode('restored') }]);
    const shown = async () => await (await readImageBlob('images/b.webp'))?.text();
    const backedUp = async () =>
      new TextDecoder().decode((await readAllImages()).find(({ name }) => name === 'b.webp')?.bytes);

    expect([await shown(), await backedUp()]).toEqual(['restored', 'restored']);
    await settleFormerPhotos();
    expect([await shown(), await backedUp()]).toEqual(['restored', 'restored']);
    expect(Object.keys(opfs.texts())).not.toContain('images/b.webp');
  });

  it('is no longer waited for once the user deletes it, and the old sweep is free again', async () => {
    await leaveOneBehind();
    keepMovingPhotos(new Set(['b.webp']));
    await deleteImageFile('images/b.webp');
    expect(useUnmovedPhotosStore.getState().photos).toEqual(new Set());
    expect(stored.get('itemgubbins:former-images-adopted')).toBe('[]');
    expect(stored.has('gubbins:last-orphan-sweep')).toBe(false);
  });

  it('is not deleted from under an old database that is still there', async () => {
    const opfs = await leaveOneBehind();
    opfs.write('gubbins.sqlite3', 'data');
    await deleteImageFile('images/b.webp');
    expect(opfs.texts()).toHaveProperty(['images/b.webp'], 'BB');
  });

  it.each([
    ['is there', () => {}],
    ['cannot be read', (opfs: SimulatedOpfs) => opfs.unreadable.add('gubbins.sqlite3')],
  ])('is copied, and never taken, while an old database %s', async (_, damage) => {
    // That database names photos of its own, and one of them can be the same file.
    const opfs = stubOpfs({
      'gubbins.sqlite3': 'data',
      'itemgubbins.sqlite3': 'restored',
      'images/a.webp': 'A',
      'images/b.webp': 'B',
      'itemgubbins-images/a.webp': 'A',
    });
    const before = opfs.texts();
    damage(opfs);
    listStoredPhotoPaths.mockResolvedValue(['images/a.webp', 'images/b.webp']);
    expect(await settleFormerPhotos()).toEqual(new Set());
    expect(opfs.texts()).toEqual({ ...before, 'itemgubbins-images/b.webp': 'B' });
  });

  it('leaves no empty file in its new place', async () => {
    const opfs = await leaveOneBehind();
    expect(opfs.texts()).not.toHaveProperty(['itemgubbins-images/b.webp']);
  });

  it('holds back the sweep of an old copy of the app until every photo has moved', async () => {
    const key = 'gubbins:last-orphan-sweep';
    const opfs = await leaveOneBehind();
    // What the old build does with the value: a sweep is due 12 hours after it.
    expect(Date.now() - Number(stored.get(key))).toBeLessThan(0);
    expect(Number.isFinite(Number(stored.get(key)))).toBe(true);

    opfs.failBefore = () => false;
    await settleFormerPhotos();
    expect(stored.has(key)).toBe(false);
    // The value is the old copy’s own when it was not this build that set it.
    stored.set(key, '1700000000000');
    await settleFormerPhotos();
    expect(stored.get(key)).toBe('1700000000000');
  });

  it('holds the sweep back when the old directory cannot even be read', async () => {
    const opfs = stubOpfs({ images: 'not a directory' });
    const left = await adoptEverything();
    expect(left).toBe('all');
    expect(Date.now() - Number(stored.get('gubbins:last-orphan-sweep'))).toBeLessThan(0);
    expect(opfs.has('images')).toBe(true);
  });

  it('is moved on the next start, and the photos of an old copy of the app are not', async () => {
    const opfs = await leaveOneBehind();
    await settleFormerPhotos();
    expect(opfs.texts()).toEqual({
      'images/typed-in-the-old-app.webp': 'T',
      'itemgubbins-images/a.webp': 'A',
      'itemgubbins-images/b.webp': 'BB',
    });
    expect(await listImageFilenames()).toEqual(['a.webp', 'b.webp']);
  });
});

describe('an empty photo file', () => {
  const empty = { name: 'a.webp', bytes: new Uint8Array() };

  it('is not shown and not backed up, because it is not a photo', async () => {
    stubOpfs({ 'itemgubbins-images/a.webp': '', 'itemgubbins-images/b.webp': 'B' });
    expect(await readImageBlob('images/a.webp')).toBeUndefined();
    expect((await readAllImages()).map(({ name }) => name)).toEqual(['b.webp']);
  });

  it.each(['itemgubbins-images/a.webp', 'images/a.webp'])(
    'is never restored over the photo at %s',
    async (path) => {
      const opfs = stubOpfs({ [path]: 'good' });
      expect((await writeImageFiles([empty])).failed).toEqual([]);
      expect(opfs.texts()).toEqual({ [path]: 'good' });
      expect(await (await readImageBlob('images/a.webp'))?.text()).toBe('good');
    },
  );

  it('is reported as missing by a restore on a device without the photo', async () => {
    const opfs = stubOpfs({});
    const report = await writeImageFiles([empty, { name: 'b.webp', bytes: new Uint8Array([66]) }]);
    expect(report.failed).toEqual(['a.webp']);
    expect(report.failure).toBeInstanceOf(Error);
    expect(opfs.texts()).toEqual({ 'itemgubbins-images/b.webp': 'B' });
  });
});

it('one photo that cannot be read does not cost a backup the others', async () => {
  const opfs = stubOpfs({ 'itemgubbins-images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
  opfs.unreadable.add('a.webp');
  expect((await readAllImages()).map(({ name }) => name)).toEqual(['b.webp']);
  expect(opfs.has('itemgubbins-images')).toBe(true);
});

it('a full reset removes the photos in both directories, so none comes back on the next start', async () => {
  const opfs = stubOpfs({ 'images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
  await removeImagesDirectory();
  expect(opfs.texts()).toEqual({});
});
