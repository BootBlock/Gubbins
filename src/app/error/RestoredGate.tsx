import type { ReactNode } from 'react';
import { RestoredScreen } from '@/app/boot/BootScreens';
import { useRestoredStore } from './useRestoredStore';

/**
 * Shows the reload page in place of the whole app after a restore that this page cannot use yet.
 *
 * It must be outside the router, the boot gate and Safe Mode. The database that they work on is replaced, its
 * worker is gone, and the stores hold the settings from before the restore. So nothing of the app may run on.
 */
export function RestoredGate({ children }: { readonly children: ReactNode }) {
  const restored = useRestoredStore((state) => state.restored);
  return restored ? <RestoredScreen shortfall={restored} /> : children;
}
