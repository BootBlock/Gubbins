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
    // The first load of the router starts transitions of its own, so only the growth counts.
    let beforeNavigation = -1;
    const reported = await collectUnhandledRejections(async () => {
      const router = await loadRouter();
      beforeNavigation = calls.length;
      await router.navigate({ to: '/contacts' });
      expect(router.state.resolvedLocation?.pathname).toBe('/contacts');
    });

    expect(calls).toHaveLength(beforeNavigation + 1);
    expect(reported).toEqual([]);
  });

  it('reports nothing when a newer navigation cuts the animation of an older one short', async () => {
    const router = await loadRouter();
    const calls = stubBrowserViewTransitions({
      skip: (index) => (index === 0 ? SKIPPED_ANIMATIONS[0] : undefined),
    });

    const reported = await collectUnhandledRejections(async () => {
      const older = router.navigate({ to: '/contacts' });
      await vi.waitFor(() => expect(calls).toHaveLength(1));
      await Promise.all([older, router.navigate({ to: '/bookings' })]);
    });

    expect(calls).toHaveLength(2);
    expect(router.state.resolvedLocation?.pathname).toBe('/bookings');
    expect(reported).toEqual([]);
  });

  /** Make every update of `router` fail, and resolve `attempted` when the router tries the first. */
  function failUpdates(router: Awaited<ReturnType<typeof loadRouter>>, failure: Error) {
    let attempt!: () => void;
    const attempted = new Promise<void>((resolve) => (attempt = resolve));
    router.startTransition = () => {
      attempt();
      return Promise.reject(failure);
    };
    return attempted;
  }

  it.each([
    { path: 'with a transition', typesSupported: true },
    { path: 'without a transition', typesSupported: false },
  ])('reports an update that fails exactly once $path', async ({ typesSupported }) => {
    const calls = stubBrowserViewTransitions();
    const router = await loadRouter({ typesSupported });
    calls.length = 0;
    const failure = new Error('the update failed');
    const attempted = failUpdates(router, failure);

    // The push returns before the router has loaded the screen, so wait for the update itself.
    const reported = await collectUnhandledRejections(() => {
      router.history.push('/contacts');
      return attempted;
    });

    expect(calls).toHaveLength(typesSupported ? 1 : 0);
    expect(reported).toEqual([failure]);
  });

  it('reports an update that fails once for each navigation that waited for it', async () => {
    stubBrowserViewTransitions();
    const router = await loadRouter();
    const failure = new Error('the update failed');
    const attempted = failUpdates(router, failure);

    // The load of a navigation that a newer one replaces settles as the newer one does. That is the
    // router's own behaviour: the app adds no report of its own, and hides none.
    const reported = await collectUnhandledRejections(() => {
      router.history.push('/contacts');
      router.history.push('/bookings');
      return attempted;
    });

    expect(reported).toEqual([failure, failure]);
  });
});
