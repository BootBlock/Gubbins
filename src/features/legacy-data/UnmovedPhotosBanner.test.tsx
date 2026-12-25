import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@/components/foundry';
import type { FormerPhotos } from '@/features/images/image-directories';
import { useUnmovedPhotosStore } from '@/features/images/unmoved-photos';
import { UnmovedPhotosBanner } from './UnmovedPhotosBanner';

const listOwnerNames = vi.fn(async (paths: readonly string[]) => paths.map((path) => `Owner of ${path}`));
vi.mock('@/db/repositories', () => ({ getImageRepository: () => ({ listOwnerNames }) }));

let next: FormerPhotos = new Set();
vi.mock('@/features/images/adopt-legacy-images', () => ({
  settleFormerPhotos: async () => next,
  forgetFormerPhotos: async () => next,
}));

async function show(photos: FormerPhotos) {
  useUnmovedPhotosStore.setState({ photos });
  render(
    <ToastProvider>
      <UnmovedPhotosBanner />
    </ToastProvider>,
  );
  await act(async () => {});
}
const banner = () => screen.queryByTestId('unmoved-photos-banner');

afterEach(() => {
  cleanup();
  useUnmovedPhotosStore.setState({ photos: new Set() });
});

describe('UnmovedPhotosBanner', () => {
  it('shows nothing when every photo moved', async () => {
    await show(new Set());
    expect(banner()).toBeNull();
  });

  it('names the items that the photos belong to', async () => {
    await show(new Set(['a.webp', 'b.webp']));
    expect(banner()?.textContent).toContain('2 photos are still in the old Gubbins storage');
    expect(screen.getByText('Owner of images/a.webp')).toBeTruthy();
    expect(screen.getByText('Owner of images/b.webp')).toBeTruthy();
  });

  it('counts the names that it does not list', async () => {
    await show(new Set(Array.from({ length: 13 }, (_, index) => `${index}.webp`)));
    expect(screen.getByTestId('unmoved-photos-owners').children).toHaveLength(11);
    expect(screen.getByText('and 3 more')).toBeTruthy();
  });

  it('says that it cannot tell which photos, when the old directory cannot be read', async () => {
    await show('all');
    expect(banner()?.textContent).toContain('could not read the old Gubbins photo storage');
    expect(screen.queryByTestId('unmoved-photos-owners')).toBeNull();
  });

  it('moves them on request, says when it cannot, and goes when it can', async () => {
    const photos = new Set(['a.webp']);
    await show(photos);
    next = photos;
    fireEvent.click(screen.getByTestId('unmoved-photos-retry'));
    expect((await screen.findByRole('alert')).textContent).toContain('could not move');
    expect(banner()).not.toBeNull();

    next = new Set();
    fireEvent.click(screen.getByTestId('unmoved-photos-retry'));
    await waitFor(() => expect(banner()).toBeNull());
    expect(await screen.findByText('All photos have moved')).toBeTruthy();
  });

  it('can be dismissed', async () => {
    await show(new Set(['a.webp']));
    fireEvent.click(screen.getByTestId('unmoved-photos-dismiss'));
    expect(banner()).toBeNull();
  });
});
