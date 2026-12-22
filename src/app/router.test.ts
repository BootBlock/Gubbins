import { describe, it, expect, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { routeTree } from '@/routeTree.gen';
import { resolveBasepath } from './router';

describe('resolveBasepath', () => {
  it('trims the trailing slash from a sub-path base', () => {
    expect(resolveBasepath('/itemGubbins/')).toBe('/itemGubbins');
    expect(resolveBasepath('/foo/bar/')).toBe('/foo/bar');
  });

  it('returns undefined for a root ("/") deployment', () => {
    expect(resolveBasepath('/')).toBeUndefined();
  });
});

describe('router basepath matching', () => {
  it('matches the index route when the app is served under /itemGubbins/', async () => {
    const router = createRouter({
      routeTree,
      basepath: '/itemGubbins',
      history: createMemoryHistory({ initialEntries: ['/itemGubbins/'] }),
    });

    await router.load();

    const routeIds = router.state.matches.map((match) => match.routeId);
    // Regression guard: without a basepath, '/itemGubbins/' would fall through to
    // Not Found instead of resolving the index route ('/').
    expect(routeIds).toContain('/');
  });
});

describe('route view transitions', () => {
  // These drive the app's real router through real navigations, because what they pin is how
  // `@tanstack/router-core` applies one: if a future version stops going through
  // `router.startViewTransition`, the app's gate and its handling of a skip are both bypassed.
  afterEach(() => {
    // happy-dom's `CSS` is a getter-only window property, so it is stubbed, never assigned.
    vi.unstubAllGlobals();
    vi.resetModules();
    delete (document as { startViewTransition?: unknown }).startViewTransition;
  });

  /** Load the live router in a browser that supports transitions and reports `ready` for each. */
  async function loadRouter(ready: () => Promise<void>) {
    vi.stubGlobal('CSS', { ...(window.CSS ?? {}), supports: vi.fn(() => true) });
    const start = vi.fn((options: { update: () => Promise<void>; types: string[] }) => ({
      ready: ready(),
      updateCallbackDone: options.update(),
    }));
    (document as { startViewTransition?: unknown }).startViewTransition = start;
    vi.resetModules();
    const { router } = await import('./router');
    router.update({ ...router.options, history: createMemoryHistory({ initialEntries: ['/'] }) });
    await router.load();
    start.mockClear();
    return { router, start };
  }

  it('cross-fades a change of screen, and not a change within one', async () => {
    const { router, start } = await loadRouter(() => Promise.resolve());

    await router.navigate({ to: '/contacts' });
    expect(start).toHaveBeenCalledTimes(1);
    expect(start.mock.calls[0]?.[0].types).toEqual(['itemgubbins-route']);

    await router.navigate({ to: '/contacts', hash: 'section' });
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('handles a transition that the next navigation skips', async () => {
    // A subclass, because `await` calls an overridden `then` only on a promise that is not a plain
    // `Promise`; `catch` always calls it. So this sees a handler whichever way it is attached.
    class ObservedPromise extends Promise<void> {
      handled = false;
      static override get [Symbol.species]() {
        return Promise;
      }
      override then: Promise<void>['then'] = (onFulfilled, onRejected) => {
        this.handled ||= typeof onRejected === 'function';
        return super.then(onFulfilled, onRejected);
      };
    }
    const observed: ObservedPromise[] = [];
    const { router, start } = await loadRouter(() => {
      const ready = new ObservedPromise((_, reject) => {
        reject(new DOMException('Transition was skipped', 'AbortError'));
      });
      observed.push(ready);
      return ready;
    });

    await router.navigate({ to: '/contacts' });

    expect(start).toHaveBeenCalled();
    expect(observed.map((ready) => ready.handled)).not.toContain(false);
  });
});
