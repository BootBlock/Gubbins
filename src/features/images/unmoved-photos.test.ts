import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { FormerPhotos } from './image-directories';
import {
  FIRST_RETRY_MS,
  LAST_RETRY_MS,
  forgetDeletedPhotos,
  keepMovingPhotos,
  movePhotosNow,
  useUnmovedPhotosStore,
} from './unmoved-photos';

const settleFormerPhotos = vi.fn<() => Promise<FormerPhotos>>();
const forgetFormerPhotos = vi.fn<() => Promise<FormerPhotos>>();
vi.mock('./adopt-legacy-images', () => ({
  settleFormerPhotos: () => settleFormerPhotos(),
  forgetFormerPhotos: () => forgetFormerPhotos(),
}));

const left = new Set(['a.webp']);
const none = new Set<string>();

beforeEach(() => {
  vi.useFakeTimers();
  settleFormerPhotos.mockReset().mockResolvedValue(left);
});

afterEach(() => {
  keepMovingPhotos(none);
  vi.useRealTimers();
});

it('tries again, less and less often, and stops when every photo has moved', async () => {
  keepMovingPhotos(left);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(settleFormerPhotos).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(settleFormerPhotos).toHaveBeenCalledTimes(1);

  settleFormerPhotos.mockResolvedValue(none);
  await vi.advanceTimersByTimeAsync(FIRST_RETRY_MS);
  expect(settleFormerPhotos).toHaveBeenCalledTimes(2);
  expect(useUnmovedPhotosStore.getState().photos).toBe(none);

  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS * 3);
  expect(settleFormerPhotos).toHaveBeenCalledTimes(2);
});

it('never waits longer than the last wait', async () => {
  keepMovingPhotos(left);
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS * 10);
  const before = settleFormerPhotos.mock.calls.length;
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS);
  expect(settleFormerPhotos.mock.calls.length).toBe(before + 1);
});

it('does nothing when every photo moved at the start', async () => {
  keepMovingPhotos(none);
  await vi.advanceTimersByTimeAsync(LAST_RETRY_MS);
  expect(settleFormerPhotos).not.toHaveBeenCalled();
});

it('makes one attempt for two requests at the same time', async () => {
  await Promise.all([movePhotosNow(), movePhotosNow()]);
  expect(settleFormerPhotos).toHaveBeenCalledTimes(1);
});

it('no longer waits for a photo that the user deleted', async () => {
  keepMovingPhotos(left);
  await forgetDeletedPhotos(new Set(['another.webp']));
  expect(useUnmovedPhotosStore.getState().photos).toBe(left);
  forgetFormerPhotos.mockResolvedValue(none);
  await forgetDeletedPhotos(left);
  expect(useUnmovedPhotosStore.getState().photos).toBe(none);
});
