/** After a loss the new database names no photo, and every photo of the lost one is still here. */
import { afterEach, expect, it, vi } from 'vitest';
import { acknowledgeDbLoss, dismissDbLoss, evaluateDbPresence, writeDbPresence } from '@/db/db-presence';
import { runAutoOrphanSweepInBrowser } from './auto-orphan-sweep';

const sweepOrphanImages = vi.hoisted(() => vi.fn());
vi.mock('./db-maintenance-actions', () => ({ sweepOrphanImages, browserMaintenancePorts: () => ({}) }));

afterEach(() => localStorage.clear());

it('waits after a loss until the user restores, although the notice was dismissed', async () => {
  sweepOrphanImages.mockResolvedValue({ supported: true, scanned: 0, referenced: 0, removed: 0 });
  const before = evaluateDbPresence(null, true, 1).marker;
  writeDbPresence(evaluateDbPresence(before, true, 2).marker);
  dismissDbLoss();
  expect(await runAutoOrphanSweepInBrowser()).toBeNull();
  expect(sweepOrphanImages).not.toHaveBeenCalled();

  acknowledgeDbLoss();
  expect(await runAutoOrphanSweepInBrowser()).not.toBeNull();
});
