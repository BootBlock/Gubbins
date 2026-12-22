import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FormerPhotos } from './image-directories';
import {
  FIRST_RETRY_MS,
  LAST_RETRY_MS,
  keepMovingPhotos,
  movePhotosNow,
  useUnmovedPhotosStore,
} from './unmoved-photos';

const adoptLegacyImages = vi.fn<() => Promise<FormerPhotos>>();
const completeImageAdoption = vi.fn();
vi.mock('./adopt-legacy-images', () => ({
  adoptLegacyImages: () => adoptLegacyImages(),
  completeImageAdoption: (left: FormerPhotos) => completeImageAdoption(left),
}));

const left = new Set(['a.webp']);
const none = new Set<string>();

beforeEach(() => {
  vi.useFakeTimers();
  adoptLegacyImages.mockReset().mockResolvedValue(left);
  completeImageAdoption.mockReset();
});

afterEach(() => {
  keepMovingPhotos(none);
  vi.useRealTimers();
});

it('tries again, less and less often, and stops when every photo has moved', async () => {
  keepMovingPhotos(left);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(adoptLegacyImages).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(adoptLegacyImages).toHaveBeenCalledTimes(1);

  adoptLegacyImages.mockResolvedValue(none);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(adoptLegacyImages).toHaveBeenCalledTimes(2);
  expect(completeImageAdoption.mock.calls).toEqual([[left], [none]]);
  expect(useUnmovedPhotosStore.getState().photos).toBe(none);

  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS * 3);
  expect(adoptLegacyImages).toHaveBeenCalledTimes(2);
});

it('never waits longer than the last wait', async () => {
  keepMovingPhotos(left);
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS * 10);
  const before = adoptLegacyImages.mock.calls.length;
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS);
  expect(adoptLegacyImages.mock.calls.length).toBe(before + 1);
});

it('does nothing when every photo moved at the start', async () => {
  keepMovingPhotos(none);
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS);
  expect(adoptLegacyImages).not.toHaveBeenCalled();
});

it('makes one attempt for two requests at the same time', async () => {
  await Promise.all([movePhotosNow(), movePhotosNow()]);
  expect(adoptLegacyImages).toHaveBeenCalledTimes(1);
});
