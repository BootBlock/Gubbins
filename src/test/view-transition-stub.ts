/**
 * Test support for the View Transitions API, which happy-dom does not have.
 */

/**
 * Install a `document.startViewTransition` that settles its promises as a browser does: the update
 * runs after the call returns, a failed update rejects all three promises, and a skipped animation
 * rejects `ready` alone. `skip` is the error of every transition, or a function that gives the error
 * of the transition with that index, if it has one. Remove it with {@link removeViewTransitionStub}.
 */
export function stubBrowserViewTransitions({
  skip,
}: { skip?: DOMException | ((index: number) => DOMException | undefined) } = {}) {
  const calls: { types?: string[] }[] = [];
  const start = (arg: (() => unknown) | { update: () => unknown; types: string[] }) => {
    const { update, types } = typeof arg === 'function' ? { update: arg, types: undefined } : arg;
    const skipped = typeof skip === 'function' ? skip(calls.length) : skip;
    calls.push({ types });
    // Three branches of one promise, because handling any of them must not count as handling another.
    const updated = Promise.resolve().then(async () => {
      await update();
    });
    return {
      updateCallbackDone: updated.then(() => {}),
      finished: updated.then(() => {}),
      ready: updated.then(() => {
        if (skipped) throw skipped;
      }),
    };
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
 */
export async function collectUnhandledRejections(action: () => unknown): Promise<unknown[]> {
  const reported: unknown[] = [];
  const listener = (reason: unknown) => reported.push(reason);
  const others = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', listener);
  try {
    await action();
    // Node reports a rejection once the microtask queue drains, so give it whole turns to do so.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    process.off('unhandledRejection', listener);
    for (const other of others) process.on('unhandledRejection', other);
  }
  return reported;
}
