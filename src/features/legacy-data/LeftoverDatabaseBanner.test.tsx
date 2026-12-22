import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ToastProvider } from '@/components/foundry';
import type { LeftoverDatabase } from '@/db/rpc/protocol';
import { useSessionStore } from '@/state/stores/useSessionStore';
import { LeftoverDatabaseBanner } from './LeftoverDatabaseBanner';

const actions = vi.hoisted(() => ({
  findLeftoverToReport: vi.fn(),
  dismissLeftover: vi.fn(),
  saveLeftover: vi.fn(),
  deleteLeftover: vi.fn(),
}));
vi.mock('./leftover-database', () => actions);
vi.mock('@/lib/when-idle', () => ({
  whenIdle: (work: () => void) => {
    work();
    return () => {};
  },
}));
const prepareSave = vi.hoisted(() => vi.fn());
vi.mock('@/lib/save-file', async (original) => ({
  ...(await original<typeof import('@/lib/save-file')>()),
  prepareSave,
}));

const leftover: LeftoverDatabase = { store: 'opfs', fingerprint: 'f', hasContent: true };
const saver = { filename: 'gubbins-old-database.zip', save: vi.fn() };
const saved = { saver, outcome: 'saved', content: 'complete', digest: 'd', photos: [], missingPhotos: 0 };
const { authority } = useSessionStore.getState();

const banner = () => screen.queryByTestId('leftover-database-banner');
const deleteButton = () => screen.queryByTestId('leftover-database-delete');

async function show() {
  render(
    <ToastProvider>
      <LeftoverDatabaseBanner />
    </ToastProvider>,
  );
  await act(async () => {});
}

async function click(id: string) {
  fireEvent.click(screen.getByTestId(id));
  await act(async () => {});
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  actions.findLeftoverToReport.mockResolvedValue(leftover);
  actions.saveLeftover.mockResolvedValue(saved);
  actions.deleteLeftover.mockResolvedValue('deleted');
  prepareSave.mockResolvedValue(saver);
});
afterEach(() => {
  cleanup();
  useSessionStore.setState({ authority });
  vi.restoreAllMocks();
});

describe('LeftoverDatabaseBanner', () => {
  it.each([
    ['there is no old database', () => actions.findLeftoverToReport.mockResolvedValue(null)],
    ['the search fails', () => actions.findLeftoverToReport.mockRejectedValue(new Error('no'))],
    [
      'the user may not make a backup',
      () => useSessionStore.setState({ authority: { mode: 'granted', grants: new Set() } }),
    ],
  ])('shows nothing when %s', async (_, arrange) => {
    arrange();
    await show();
    expect(banner()).toBeNull();
  });

  it('offers a copy first, and the deletion only after it', async () => {
    await show();
    expect(banner()?.textContent).toContain('separate database from the old Gubbins app');
    expect(deleteButton()).toBeNull();

    await click('leftover-database-save');
    expect(actions.saveLeftover).toHaveBeenCalledWith(leftover, saver);
    expect(banner()?.textContent).toContain(saver.filename);

    actions.findLeftoverToReport.mockResolvedValue(null);
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    expect(actions.deleteLeftover).toHaveBeenCalledWith(leftover, saved);
    await waitFor(() => expect(banner()).toBeNull());
    expect(await screen.findByText('The old database was deleted')).toBeTruthy();
  });

  it('does nothing when the user closes the save dialog', async () => {
    prepareSave.mockResolvedValue(null);
    await show();
    await click('leftover-database-save');
    expect(actions.saveLeftover).not.toHaveBeenCalled();
    expect(deleteButton()).toBeNull();
  });

  it('says when the copy could not be saved, and does not offer the deletion', async () => {
    actions.saveLeftover.mockRejectedValue(new Error('no such table'));
    await show();
    await click('leftover-database-save');
    expect(screen.getByRole('alert').textContent).toContain('could not save the copy');
    expect(deleteButton()).toBeNull();
  });

  it('says when the copy is not complete, and does not offer the deletion', async () => {
    actions.saveLeftover.mockResolvedValue({ ...saved, content: 'partial' });
    await show();
    await click('leftover-database-save');
    expect(banner()?.textContent).toContain('could not read all of the old database');
    expect(deleteButton()).toBeNull();
  });

  it('does not offer the deletion to a user who may not change storage', async () => {
    useSessionStore.setState({ authority: { mode: 'granted', grants: new Set(['backup:read']) } });
    await show();
    await click('leftover-database-save');
    expect(banner()?.textContent).toContain('do not have permission to delete');
    expect(banner()?.textContent).toContain('do not have permission to restore');
    expect(deleteButton()).toBeNull();
  });

  it.each([
    ['confirm-saved-cancel', 0],
    ['confirm-saved-continue', 1],
  ])('asks first when the browser cannot confirm the save (%s)', async (answer, deletions) => {
    actions.saveLeftover.mockResolvedValue({ ...saved, outcome: 'unverified' });
    await show();
    await click('leftover-database-save');
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    expect(actions.deleteLeftover).not.toHaveBeenCalled();
    await click(answer);
    expect(actions.deleteLeftover).toHaveBeenCalledTimes(deletions);
  });

  it('asks for a new copy when the old app changed the database after the first', async () => {
    actions.deleteLeftover.mockResolvedValue('changed');
    await show();
    await click('leftover-database-save');
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    expect(screen.getByRole('alert').textContent).toContain('nothing was deleted');
    expect(deleteButton()).toBeNull();
    expect(screen.queryByTestId('leftover-database-save')).not.toBeNull();
  });

  it('says when the deletion failed, and lets the user try again', async () => {
    actions.deleteLeftover.mockRejectedValue(new Error('locked'));
    await show();
    await click('leftover-database-save');
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    expect(screen.getByRole('alert').textContent).toContain('could not delete');
    expect(deleteButton()).not.toBeNull();
  });

  it('can be dismissed, for this database', async () => {
    await show();
    await click('leftover-database-dismiss');
    expect(actions.dismissLeftover).toHaveBeenCalledWith(leftover);
    expect(banner()).toBeNull();
  });

  it('asks before it deletes, and does nothing when the user keeps it', async () => {
    await show();
    await click('leftover-database-save');
    await click('leftover-database-delete');
    expect(actions.deleteLeftover).not.toHaveBeenCalled();
    await click('leftover-database-keep');
    expect(actions.deleteLeftover).not.toHaveBeenCalled();
    expect(screen.queryByTestId('leftover-database-confirm')).toBeNull();
  });

  it('can save again after the user did not get the file, and then deletes against the new copy', async () => {
    actions.saveLeftover.mockResolvedValueOnce({ ...saved, outcome: 'unverified', digest: 'first' });
    await show();
    await click('leftover-database-save');
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    await click('confirm-saved-cancel');
    expect(screen.getByTestId('leftover-database-save').textContent).toBe('Save again');
    await click('leftover-database-save');
    await click('leftover-database-delete');
    await click('leftover-database-confirm');
    expect(actions.deleteLeftover).toHaveBeenCalledExactlyOnceWith(leftover, saved);
  });

  it('does not say that another database was copied', async () => {
    await show();
    await click('leftover-database-save');
    await click('leftover-database-dismiss');
    actions.findLeftoverToReport.mockResolvedValue({ ...leftover, store: 'sahpool' });
    await act(async () => useSessionStore.setState({ authority: { mode: 'granted', grants: new Set() } }));
    await act(async () => useSessionStore.setState({ authority }));
    expect(banner()).not.toBeNull();
    expect(deleteButton()).toBeNull();
  });

  it('shows the name of the file as the user typed it', async () => {
    actions.saveLeftover.mockResolvedValue({ ...saved, saver: { ...saver, filename: 'my *old* _db_.zip' } });
    await show();
    await click('leftover-database-save');
    expect(banner()?.textContent).toContain('my *old* _db_.zip');
  });

  it('says that a file which is no backup cannot be restored', async () => {
    actions.saveLeftover.mockResolvedValue({ ...saved, content: 'stored', missingPhotos: 2 });
    await show();
    await click('leftover-database-save');
    expect(banner()?.textContent).toContain('cannot restore this file');
    expect(banner()?.textContent).toContain('2 photos are not in the file');
    expect(banner()?.textContent).not.toContain('Merge');
    expect(deleteButton()).toBeNull();
  });
});
