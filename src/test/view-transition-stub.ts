/**
 * Test support for the View Transitions API, which happy-dom does not have.
 */

import { ASYNC_UTIL_TIMEOUT_MS } from '../../vitest.timeouts';

/** The promises of a transition that {@link stubBrowserViewTransitions} started. */
export type StubbedViewTransition = Pick<ViewTransition, 'updateCallbackDone' | 'finished' | 'ready'>;

/**
 * Install a `document.startViewTransition` that settles its promises as a browser does: the update
 * runs after the call returns, a failed update rejects all three promises, and a skipped animation
 * rejects `ready` alone. `skip` is the error of every transition, or a function that gives the error
 * of the transition with that index, if it has one. `onStart` receives each transition as it starts,
 * for a test that must wait for one of its promises. Remove it with {@link removeViewTransitionStub}.
 */
export function stubBrowserViewTransitions({
  skip,
  onStart,
}: {
  skip?: DOMException | ((index: number) => DOMException | undefined);
  onStart?: (transition: StubbedViewTransition) => void;
} = {}) {
  const calls: { types?: string[] }[] = [];
  const start = (arg: (() => unknown) | { update: () => unknown; types: string[] }) => {
    const { update, types } = typeof arg === 'function' ? { update: arg, types: undefined } : arg;
    const skipped = typeof skip === 'function' ? skip(calls.length) : skip;
    calls.push({ types });
    // Three branches of one promise, because handling any of them must not count as handling another.
    const updated = Promise.resolve().then(async () => {
      await update();
    });
    const transition: StubbedViewTransition = {
      updateCallbackDone: updated.then(() => {}),
      finished: updated.then(() => {}),
      ready: updated.then(() => {
        if (skipped) throw skipped;
      }),
    };
    onStart?.(transition);
    return transition;
  };
  (document as { startViewTransition?: unknown }).startViewTransition = start;
  return calls;
}

export function removeViewTransitionStub() {
  delete (document as { startViewTransition?: unknown }).startViewTransition;
}

/** The animation skips that a browser reports in normal use, one for each error it rejects with. */
export const SKIPPED_ANIMATIONS = [
  new DOMException('Transition was skipped', 'AbortError'),
  new DOMException('Transition was aborted because of invalid state', 'InvalidStateError'),
  new DOMException('Transition was aborted because of timeout in DOM update', 'TimeoutError'),
];

/**
 * Run `action` and return every rejection that nothing handled, which is what a browser reports as an
 * uncaught error. Vitest's own listeners are set aside meanwhile, or an expected report would fail
 * the run.
 *
 * They are put back on every path. An `action` that throws, rejects or never settles would otherwise
 * leave this collector in their place, and it would swallow every later rejection in the worker. So
 * an `action` that has not settled after `timeout` milliseconds fails the collection. The default is the
 * budget of every other wait in the suite, because an `action` may load a screen on a busy machine.
 */
export async function collectUnhandledRejections(
  action: () => unknown,
  { timeout = ASYNC_UTIL_TIMEOUT_MS }: { timeout?: number } = {},
): Promise<unknown[]> {
  const reported: unknown[] = [];
  const listener = (reason: unknown) => reported.push(reason);
  const others = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', listener);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      action(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`the action did not settle within ${timeout} ms`)),
          timeout,
        );
      }),
    ]);
    // Node reports a rejection once the microtask queue drains, so give it whole turns to do so.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    clearTimeout(timer);
    process.off('unhandledRejection', listener);
    for (const other of others) process.on('unhandledRejection', other);
  }
  return reported;
}
