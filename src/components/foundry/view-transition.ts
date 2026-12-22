/**
 * view-transition — the single gated seam for the View Transitions API (visual-flair F6).
 *
 * The big discrete in-app swaps — top-level route navigations and the inventory density
 * (Visual ↔ Data) restyle — dissolve gracefully via `document.startViewTransition` instead
 * of hard-cutting. This module owns the whole decision in ONE place so route code and the
 * density toggle share it and no call site hand-rolls the feature-detect / reduced-motion /
 * "reduce effects" gate:
 *
 *  - {@link withViewTransition} wraps an imperative DOM update (the density toggle) — it is
 *    the general-purpose seam for any non-route swap.
 *  - {@link startRouteViewTransition} is how the router applies a navigation, so *every*
 *    navigation (declarative `<Link>` and imperative `navigate`) goes through the same predicate
 *    at the router level, with no per-screen wiring.
 *  - {@link useViewTransitionsEnabled} is the reactive read for render-time decisions (e.g.
 *    suppressing an entrance animation that would otherwise double up with the cross-fade).
 *
 * **Progressive enhancement.** Where the API is unavailable, or the user prefers reduced
 * motion, or has turned "Reduce effects" on (both via the shared decoration-motion gate), the
 * transition is skipped *entirely*: the DOM update runs directly with no cross-fade, falling back
 * to the existing
 * `animate-rise` / list entrances. A transition never traps focus, never swallows the update
 * if it throws or its promises reject, and never leaves the SPA half-transitioned — the
 * update always happens. The CSS side (`::view-transition-*` in `styles/index.css`) carries a
 * belt-and-braces `prefers-reduced-motion` guard on top of this JS skip.
 */
import { flushSync } from 'react-dom';
import { decorationMotionReduced, useDecorationMotionReduced } from './decoration-motion';

/**
 * The named view-transition type applied to route navigations. Not required for the plain
 * root cross-fade (the CSS targets `root` directly), but naming the transition keeps it
 * self-documenting and leaves a hook for future route-specific choreography.
 */
export const ROUTE_VIEW_TRANSITION_TYPE = 'itemgubbins-route';

/**
 * `true` when this environment supports same-document view transitions. `lib.dom` types
 * `startViewTransition` as always-present, but it is genuinely absent on older browsers and
 * in the (happy-dom / SSR) test environment — so the runtime `typeof` guard is load-bearing.
 */
export function viewTransitionsSupported(): boolean {
  return typeof document !== 'undefined' && typeof document.startViewTransition === 'function';
}

/**
 * `true` when this environment can select on a view transition's *type*
 * (`:active-view-transition-type()`).
 *
 * Route transitions pass their types in the object form of `document.startViewTransition`. A browser
 * that has the API but not the types throws on that form, so {@link startRouteViewTransition} runs
 * the navigation directly there. Those browsers lose a decorative cross-fade and nothing else.
 */
export function viewTransitionTypesSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    window.CSS?.supports?.('selector(:active-view-transition-type(a))') === true
  );
}

/**
 * The pure gate: should the given (decoration-)reduced state permit a view-transition? Kept
 * pure (state in, boolean out) so the imperative reader ({@link shouldViewTransition}) and the
 * reactive hook ({@link useViewTransitionsEnabled}) can't drift.
 *
 * **F9 seam (wired):** `reduced` comes from the shared decoration-motion gate
 * ({@link decorationMotionReduced} / {@link useDecorationMotionReduced}), which OR's the OS
 * reduced-motion preference with the "Reduce effects" appearance switch — so both turn the
 * cross-fade off, at every call site, from one place.
 */
function computeShouldViewTransition(reduced: boolean): boolean {
  return viewTransitionsSupported() && !reduced;
}

/**
 * Imperative gate — evaluated at the moment of an action (a click). Reads the decoration-motion
 * gate live (OS reduced-motion OR "Reduce effects"). Use {@link useViewTransitionsEnabled} for
 * render-time decisions.
 */
export function shouldViewTransition(): boolean {
  return computeShouldViewTransition(decorationMotionReduced());
}

/**
 * Reactive gate for render-time decisions — re-renders the consumer when the OS reduced-motion
 * preference or the "Reduce effects" switch changes. A screen uses this to drop an entrance
 * animation that would otherwise double up with the cross-fade (see `InventoryScreen`'s density
 * slide).
 */
export function useViewTransitionsEnabled(): boolean {
  return computeShouldViewTransition(useDecorationMotionReduced());
}

/**
 * Handle every rejection of a transition's `ready` and `finished` promises.
 *
 * They reject when the browser skips the animation, which happens in normal use: the next transition
 * started, the tab is hidden, the window was resized, or the update was slow. The update is still
 * applied in each case, so there is nothing to report. They also reject when the update itself
 * failed, but `updateCallbackDone` rejects with the same reason, and it is the one promise left for the
 * caller to deal with, so that a failed update is reported once and not three times.
 */
export function ignoreSkippedAnimation(transition: Pick<ViewTransition, 'ready' | 'finished'>): void {
  transition.ready.catch(() => {});
  transition.finished.catch(() => {});
}

/**
 * Run `update` (a DOM mutation) inside a view transition when one is warranted, else run it
 * directly. The update is flushed synchronously (`flushSync`) so the transition captures the
 * *settled* new DOM rather than a mid-animation frame.
 *
 * Robustness is the whole point of centralising this:
 *  - If the gate says no (unsupported / reduced motion / effects off) the update runs
 *    directly and no cross-fade is attempted.
 *  - If `startViewTransition` throws synchronously, the update still runs.
 *  - An animation the browser skips is not an error; see {@link ignoreSkippedAnimation}.
 *  - An update that fails inside the transition is reported once, as an unhandled rejection of
 *    `updateCallbackDone`, which is left alone here for that reason.
 */
export function withViewTransition(update: () => void): void {
  if (!shouldViewTransition()) {
    update();
    return;
  }
  try {
    const transition = document.startViewTransition(() => {
      flushSync(update);
    });
    ignoreSkippedAnimation(transition);
  } catch {
    // The API is present but refused to start — fall back so the update is never dropped.
    update();
  }
}

/** What {@link startRouteViewTransition} needs to know about a navigation. */
interface RouteChangeInfo {
  readonly pathChanged: boolean;
}

/**
 * The ON/OFF lever for route navigation, gated by the same predicate as {@link withViewTransition}:
 * the transition types to cross-fade with, or `false` to apply the navigation directly.
 *
 * Scoped to **pathname** changes — a screen-to-screen navigation — so an in-screen
 * search/hash-only param update (which keeps its own local swap animation) is not
 * cross-faded.
 */
export function resolveRouteViewTransitionTypes({ pathChanged }: RouteChangeInfo): string[] | false {
  return pathChanged && shouldViewTransition() && viewTransitionTypesSupported()
    ? [ROUTE_VIEW_TRANSITION_TYPE]
    : false;
}

/**
 * Apply a route navigation's DOM update, inside a view transition when one is warranted.
 *
 * Resolves once the update has been applied, and rejects if the update fails, whether or not a
 * transition ran — the router waits on it before it settles the navigation. A failure needs no report
 * here, and must not be hidden here: the router's load rejects with it, and nothing handles that load
 * for a navigation, so it already appears. It appears once for each navigation that waited for the
 * update, because the load of a navigation that a newer one replaced settles as the newer one does.
 * To resolve here after a report would stop the repeats, but a caller that waits for a load
 * (`router.load()`, `router.invalidate()`) would then see a failed one succeed.
 *
 * A caller of `router.navigate()` never sees the failure. The router settles that promise only at the
 * end of an update that completes, whatever this function returns. So after a failed update it stays
 * pending until a later navigation completes, and then it resolves with that one.
 * `src/app/router.test.ts` pins each of these counts, and what becomes of the promise.
 */
export function startRouteViewTransition(
  update: () => Promise<void>,
  change: RouteChangeInfo,
): Promise<void> {
  const types = resolveRouteViewTransitionTypes(change);
  if (types === false) return update();
  const transition = document.startViewTransition({ update, types });
  ignoreSkippedAnimation(transition);
  return transition.updateCallbackDone;
}
