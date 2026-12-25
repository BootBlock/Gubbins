/**
 * The `persist` middleware for every store that is kept in `localStorage`, with a way to stop the writes.
 *
 * A store saves its **whole** state on each change. After a restore has put the settings from a backup into
 * `localStorage`, the stores of this page still have the settings from before it, and only a reload reads the
 * restored ones. One late change would thus save all the old settings over them. {@link holdStoredSettings}
 * prevents that until the page is gone.
 *
 * `persist.test.ts` fails when a store imports the middleware from zustand and so misses the hold.
 */
import { createJSONStorage, persist as zustandPersist } from 'zustand/middleware';

let held = false;

/**
 * Stop every persisted store from changing `localStorage`. There is no way back, on purpose: call it only when
 * this page must reload. The stores still work in memory until then.
 */
export function holdStoredSettings(): void {
  held = true;
}

/** True once {@link holdStoredSettings} was called, for code that writes the blob of a store itself. */
export function areStoredSettingsHeld(): boolean {
  return held;
}

/** `undefined` when site data is blocked. The middleware then keeps the state in memory, as it always did. */
function deviceStorage() {
  const storage = createJSONStorage<unknown>(() => window.localStorage);
  if (!storage) return undefined;
  return {
    ...storage,
    setItem: (...args: Parameters<typeof storage.setItem>) => (held ? undefined : storage.setItem(...args)),
    removeItem: (name: string) => (held ? undefined : storage.removeItem(name)),
  };
}

export const persist = ((config: never, options: object) =>
  zustandPersist(config, {
    storage: deviceStorage(),
    ...options,
  } as never)) as unknown as typeof zustandPersist;
