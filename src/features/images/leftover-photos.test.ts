// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SimulatedOpfs } from '../../test/simulated-opfs';
import { recordFormerPhotos } from './image-directories';
import { deleteLeftoverPhotos, readLeftoverPhotos } from './leftover-photos';

let opfs: SimulatedOpfs;

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  const stored = new Map<string, string>();
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => void stored.set(key, value),
    removeItem: (key: string) => void stored.delete(key),
  });
  opfs = new SimulatedOpfs();
  opfs.write('itemgubbins-images/moved.webp', 'ours');
  opfs.write('images/ours.webp', 'ours, which did not move');
  opfs.write('images/theirs.webp', 'T');
  opfs.write('images/empty.webp', '');
  opfs.install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const namesOf = async (named: string[] = []) =>
  (await readLeftoverPhotos(new Set(named))).photos.map(({ name }) => name);

it('reads the photos of the old app, and not the ones of this build', async () => {
  recordFormerPhotos(new Set(['ours.webp']));
  expect(await namesOf()).toEqual(['theirs.webp']);
});

it('takes a photo of this build that the old database names as well', async () => {
  recordFormerPhotos(new Set(['ours.webp']));
  expect(await namesOf(['ours.webp'])).toEqual(['ours.webp', 'theirs.webp']);
});

it('reads every photo when it is not known whose they are', async () => {
  recordFormerPhotos('all');
  expect(await namesOf()).toEqual(['ours.webp', 'theirs.webp']);
});

it('says when a photo could not be read, and still gives the others', async () => {
  recordFormerPhotos(new Set());
  opfs.unreadable.add('ours.webp');
  expect(await readLeftoverPhotos(new Set())).toMatchObject({
    photos: [{ name: 'theirs.webp' }],
    complete: false,
  });
});

it('has no photos when there is no such directory', async () => {
  new SimulatedOpfs().install();
  expect(await readLeftoverPhotos(new Set())).toEqual({ photos: [], complete: true, missing: 0 });
  await deleteLeftoverPhotos(['theirs.webp']);
});

it('deletes the named photos of the old app, and never one of this build', async () => {
  recordFormerPhotos(new Set(['ours.webp']));
  await deleteLeftoverPhotos(['ours.webp', 'theirs.webp', 'moved.webp']);
  expect(Object.keys(opfs.texts())).toEqual([
    'itemgubbins-images/moved.webp',
    'images/ours.webp',
    'images/empty.webp',
  ]);
});

it('counts the photos that the old database names and that have no file', async () => {
  recordFormerPhotos(new Set());
  const named = new Set(['theirs.webp', 'empty.webp', 'gone.webp', 'moved.webp']);
  expect(await readLeftoverPhotos(named)).toMatchObject({ complete: true, missing: 2 });
});

it('gives the names of the photos that it could not delete', async () => {
  recordFormerPhotos(new Set(['ours.webp']));
  opfs.failBefore = (operation) => operation === 'remove theirs.webp';
  expect(await deleteLeftoverPhotos(['ours.webp', 'theirs.webp', 'empty.webp'])).toEqual(['theirs.webp']);
});

it('deletes nothing while it is not known whose the photos are', async () => {
  recordFormerPhotos('all');
  const before = opfs.texts();
  expect(await deleteLeftoverPhotos(['ours.webp', 'theirs.webp'])).toEqual(['ours.webp', 'theirs.webp']);
  expect(opfs.texts()).toEqual(before);
});
