import { describe, it, expect, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { routeTree } from '@/routeTree.gen';
import {
  collectUnhandledRejections,
  removeViewTransitionStub,
  SKIPPED_ANIMATIONS,
  stubBrowserViewTransitions,
} from '@/test/view-transition-stub';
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
  // `router.startViewTransition`, the app's gate and its handling of a skip are both bypassed, and
  // if it starts to handle a failed load, a failed update is no longer reported.
  afterEach(() => {
    // happy-dom's `CSS` is a getter-only window property, so it is stubbed, never assigned.
    vi.unstubAllGlobals();
    vi.resetModules();
    removeViewTransitionStub();
    // Each import of a route module makes the router plugin's hot-reload code refresh the last router,
    // and a router left mid-navigation by a failed update would report that failure again every time.
    delete (window as { __TSR_ROUTER__?: unknown }).__TSR_ROUTER__;
  });

  /** Load a fresh copy of the live router, listening to its history as the mounted app does. */
  async function loadRouter({ typesSupported = true } = {}) {
    vi.stubGlobal('CSS', { ...(window.CSS ?? {}), supports: vi.fn(() => typesSupported) });
    vi.resetModules();
    const { router } = await import('./router');
    router.update({ ...router.options, history: createMemoryHistory({ initialEntries: ['/'] }) });
    await router.load();
    router.history.subscribe(router.load);
    return router;
  }

  it('cross-fades a change of screen, and not a change within one', async () => {
    const calls = stubBrowserViewTransitions();
    const router = await loadRouter();
    calls.length = 0;

    await router.navigate({ to: '/contacts' });
    expect(calls).toEqual([{ types: ['itemgubbins-route'] }]);

    await router.navigate({ to: '/contacts', hash: 'section' });
    expect(calls).toHaveLength(1);
  });

  it.each(SKIPPED_ANIMATIONS)('reports nothing when the browser skips the animation (%s)', async (skip) => {
    const calls = stubBrowserViewTransitions({ skip });
    const reported = await collectUnhandledRejections(async () => {
      const router = await loadRouter();
      await router.navigate({ to: '/contacts' });
      expect(router.state.resolvedLocation?.pathname).toBe('/contacts');
    });

    expect(calls.length).toBeGreaterThan(0);
    expect(reported).toEqual([]);
  });

  it.each([
    { path: 'with a transition', typesSupported: true },
    { path: 'without a transition', typesSupported: false },
  ])('reports an update that fails exactly once $path', async ({ typesSupported }) => {
    const calls = stubBrowserViewTransitions();
    const router = await loadRouter({ typesSupported });
    calls.length = 0;
    const failure = new Error('the update failed');
    router.startTransition = () => Promise.reject(failure);

    const reported = await collectUnhandledRejections(() => router.history.push('/contacts'));

    expect(calls).toHaveLength(typesSupported ? 1 : 0);
    expect(reported).toEqual([failure]);
  });
});
