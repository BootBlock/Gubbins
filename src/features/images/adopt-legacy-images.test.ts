// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../../test/simulated-opfs';
import { adoptLegacyImages } from './adopt-legacy-images';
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

let marker: Map<string, string>;
const storage = () =>
  ({
    getItem: (key: string) => marker.get(key) ?? null,
    setItem: (key: string, value: string) => void marker.set(key, value),
  }) as unknown as Storage;

function stubOpfs(files: Record<string, string>, move: MoveSupport = 'every-form'): SimulatedOpfs {
  const opfs = new SimulatedOpfs();
  opfs.move = move;
  for (const [name, content] of Object.entries(files)) opfs.write(name, content);
  return opfs.install();
}

beforeEach(() => {
  marker = new Map();
  vi.stubGlobal('localStorage', storage());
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

      await adoptLegacyImages(storage());

      expect(opfs.texts()).toEqual({ 'itemgubbins-images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
      // An old copy of the app sweeps this directory, so nothing of ours may stay in it.
      expect(opfs.has('images')).toBe(false);
      expect(await (await readImageBlob('images/a.webp'))?.text()).toBe('A');
    },
  );

  it('moves the photos that it can, and tries the others again on the next start', async () => {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B', 'images/c.webp': 'C' }, 'none');
    opfs.failBefore = (operation) => operation === 'write b.webp';
    (await adoptLegacyImages(storage())).complete();
    expect(Object.keys(opfs.texts())).toEqual(
      expect.arrayContaining(['images/b.webp', 'itemgubbins-images/a.webp', 'itemgubbins-images/c.webp']),
    );

    opfs.failBefore = () => false;
    (await adoptLegacyImages(storage())).complete();
    expect(opfs.texts()).toMatchObject({ 'itemgubbins-images/b.webp': 'B' });
    expect(opfs.has('images')).toBe(false);
  });

  it('looks again until the database has opened, because the old build may still be in use', async () => {
    stubOpfs({ 'images/a.webp': 'A' });
    await adoptLegacyImages(storage()); // The database then did not open, so nothing is recorded.

    const opfs = stubOpfs({ 'images/added-since.webp': 'S' });
    await adoptLegacyImages(storage());
    expect(opfs.texts()).toEqual({ 'itemgubbins-images/added-since.webp': 'S' });
  });

  it('leaves alone what an old copy of the app stores after the adoption', async () => {
    stubOpfs({ 'images/a.webp': 'A' });
    (await adoptLegacyImages(storage())).complete();

    const opfs = stubOpfs({ 'images/typed-in-the-old-app.webp': 'T' });
    (await adoptLegacyImages(storage())).complete();
    expect(opfs.texts()).toEqual({ 'images/typed-in-the-old-app.webp': 'T' });
  });
});

describe('giving the photos back to a build that keeps its database', () => {
  it.each(['every-form', 'none'] as const)('returns every photo (move: %s)', async (move) => {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'B' }, move);
    await (await adoptLegacyImages(storage())).undo();
    expect(opfs.texts()).toEqual({ 'images/a.webp': 'A', 'images/b.webp': 'B' });
  });

  it('never puts the empty file of an interrupted move over the photo', async () => {
    const opfs = stubOpfs({ 'images/a.webp': 'A' }, 'none');
    opfs.failBefore = (operation) => operation === 'write a.webp';
    const adoption = await adoptLegacyImages(storage());
    expect(opfs.texts()).toEqual({ 'images/a.webp': 'A', 'itemgubbins-images/a.webp': '' });

    opfs.failBefore = () => false;
    await adoption.undo();
    expect(opfs.texts()).toEqual({ 'images/a.webp': 'A' });
  });
});

describe('a photo that could not be moved', () => {
  /** `b.webp` stays in the old directory, with the empty file that the attempt to copy it left. */
  async function leaveOneBehind(): Promise<SimulatedOpfs> {
    const opfs = stubOpfs({ 'images/a.webp': 'A', 'images/b.webp': 'BB' }, 'none');
    opfs.failBefore = (operation) => operation === 'write b.webp';
    (await adoptLegacyImages(storage())).complete();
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
    (await adoptLegacyImages(storage())).complete();
    expect([await shown(), await backedUp()]).toEqual(['restored', 'restored']);
    expect(Object.keys(opfs.texts())).not.toContain('images/b.webp');
  });

  it('is moved on the next start, and the photos of an old copy of the app are not', async () => {
    const opfs = await leaveOneBehind();
    (await adoptLegacyImages(storage())).complete();
    expect(opfs.texts()).toEqual({
      'images/typed-in-the-old-app.webp': 'T',
      'itemgubbins-images/a.webp': 'A',
      'itemgubbins-images/b.webp': 'BB',
    });
    expect(await listImageFilenames()).toEqual(['a.webp', 'b.webp']);
  });
});

it('one photo that cannot be read does not cost a backup the others', async () => {
  const opfs = stubOpfs({ 'itemgubbins-images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
  const prototype = globalThis.FileSystemFileHandle.prototype;
  const { getFile } = prototype;
  prototype.getFile = function () {
    return this.name === 'a.webp' ? Promise.reject(new Error('I/O error')) : getFile.call(this);
  };
  try {
    expect((await readAllImages()).map(({ name }) => name)).toEqual(['b.webp']);
  } finally {
    prototype.getFile = getFile;
  }
  expect(opfs.has('itemgubbins-images')).toBe(true);
});

it('a full reset removes the photos in both directories, so none comes back on the next start', async () => {
  const opfs = stubOpfs({ 'images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
  await removeImagesDirectory();
  expect(opfs.texts()).toEqual({});
});
