// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs, type MoveSupport } from '../../test/simulated-opfs';
import { adoptLegacyImages } from './adopt-legacy-images';
import { readImageBlob, removeImagesDirectory } from './opfs-images';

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
    (await adoptLegacyImages(storage()))();
    expect(Object.keys(opfs.texts())).toEqual(
      expect.arrayContaining(['images/b.webp', 'itemgubbins-images/a.webp', 'itemgubbins-images/c.webp']),
    );

    opfs.failBefore = () => false;
    (await adoptLegacyImages(storage()))();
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
    (await adoptLegacyImages(storage()))();

    const opfs = stubOpfs({ 'images/typed-in-the-old-app.webp': 'T' });
    (await adoptLegacyImages(storage()))();
    expect(opfs.texts()).toEqual({ 'images/typed-in-the-old-app.webp': 'T' });
  });
});

it('a full reset removes the photos in both directories, so none comes back on the next start', async () => {
  const opfs = stubOpfs({ 'images/a.webp': 'A', 'itemgubbins-images/b.webp': 'B' });
  await removeImagesDirectory();
  expect(opfs.texts()).toEqual({});
});
