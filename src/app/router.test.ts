import { describe, it, expect, afterEach, vi } from 'vitest';
import { createMemoryHistory, createRouter } from '@tanstack/react-router';
import { routeTree } from '@/routeTree.gen';
import {
  collectUnhandledRejections,
  removeViewTransitionStub,
  SKIPPED_ANIMATIONS,
  stubBrowserViewTransitions,
  type StubbedViewTransition,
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
    // Loaded before the collection, whose deadline is for the navigation alone. The first load starts
    // transitions of its own, so they are not counted.
    const router = await loadRouter();
    calls.length = 0;
    const reported = await collectUnhandledRejections(async () => {
      await router.navigate({ to: '/contacts' });
      expect(router.state.resolvedLocation?.pathname).toBe('/contacts');
    });

    expect(calls).toHaveLength(1);
    expect(reported).toEqual([]);
  });

  /**
   * Keep the first update of `router` open: it starts, and then waits for `release`. `opened`
   * resolves when it has started.
   *
   * As in the mounted app, the update is applied when the router asks, and what the router then
   * waits for is the word that the screen has rendered.
   */
  function holdFirstUpdate(router: Awaited<ReturnType<typeof loadRouter>>) {
    const startTransition = router.startTransition;
    let open!: () => void;
    let release!: () => void;
    const opened = new Promise<void>((resolve) => (open = resolve));
    const released = new Promise<void>((resolve) => (release = resolve));
    router.startTransition = async (fn) => {
      router.startTransition = startTransition;
      fn();
      open();
      await released;
      return false;
    };
    return { opened, release };
  }

  it('reports nothing when a newer navigation starts while the update of an older one is open', async () => {
    const router = await loadRouter();
    const transitions: StubbedViewTransition[] = [];
    stubBrowserViewTransitions({
      // The browser skips the animation of a transition when the next one starts.
      skip: (index) => (index === 0 ? SKIPPED_ANIMATIONS[0] : undefined),
      onStart: (transition) => transitions.push(transition),
    });
    const resolved: string[] = [];
    router.subscribe('onResolved', ({ toLocation }) => resolved.push(toLocation.pathname));
    const held = holdFirstUpdate(router);

    const reported = await collectUnhandledRejections(async () => {
      const older = router.navigate({ to: '/contacts' });
      await held.opened;
      expect(transitions).toHaveLength(1);

      // The newer navigation runs from start to finish inside the update of the older one.
      await router.navigate({ to: '/bookings' });
      expect(transitions).toHaveLength(2);
      expect(resolved).toEqual(['/bookings']);

      held.release();
      await Promise.all([older, transitions[0].updateCallbackDone]);
    });

    // The older update found itself replaced, so it resolved nothing.
    expect(resolved).toEqual(['/bookings']);
    expect(router.state.resolvedLocation?.pathname).toBe('/bookings');
    expect(reported).toEqual([]);
  });

  /**
   * Make every update of `router` fail, and resolve `attempted` when the router tries the first. If
   * the router never tries one, the collection that waits for `attempted` fails on its own deadline.
   */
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

  it('leaves a navigation whose update fails pending until a later one completes, then resolves it', async () => {
    stubBrowserViewTransitions();
    const router = await loadRouter();
    const startTransition = router.startTransition;
    const failure = new Error('the update failed');
    const attempted = failUpdates(router, failure);

    // The router settles the promise of `navigate()` at the end of an update that completes, and
    // nowhere else. So a caller that waits for it learns nothing of the failure.
    let outcome = 'pending';
    const reported = await collectUnhandledRejections(() => {
      void router.navigate({ to: '/contacts' }).then(
        () => (outcome = 'resolved'),
        () => (outcome = 'rejected'),
      );
      return attempted;
    });

    expect(reported).toEqual([failure]);
    expect(outcome).toBe('pending');

    // The end of the next update that completes settles every navigation still waiting.
    router.startTransition = startTransition;
    await router.navigate({ to: '/bookings' });
    expect(router.state.resolvedLocation?.pathname).toBe('/bookings');
    // The newest settles first and the ones behind it follow, so wait for this one's turn.
    await vi.waitFor(() => expect(outcome).toBe('resolved'));
  });
});
