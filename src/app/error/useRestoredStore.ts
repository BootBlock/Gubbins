/**
 * The restore that this page waits to be reloaded for, or `null`.
 *
 * It is apart from the screens that start a restore, because one can go while its restore runs: a reminder
 * that is clicked, the Back button or a link changes the route. {@link RestoredGate} reads it above them all.
 */
import { create } from 'zustand';
import type { RestoreShortfall } from './restore-shortfall';

export const useRestoredStore = create<{ readonly restored: RestoreShortfall | null }>(() => ({
  restored: null,
}));

/** Show only the reload page from now on. Only a reload ends that. */
export function requireReload(restored: RestoreShortfall): void {
  useRestoredStore.setState({ restored });
}
