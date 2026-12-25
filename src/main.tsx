import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/index.css';
import { App } from './App';
import { usePreferencesStore } from '@/state/stores/usePreferencesStore';
import { applyAppearance } from '@/features/settings/theme';
import { startLabClock } from '@/features/lab/lab-clock';
import { startClockSkew } from '@/features/clock-skew/clock-skew';
import { startSettingsSync } from '@/features/settings/settings-sync-runtime';
import { completeGoogleAuthRedirect } from '@/features/sync/providers/google-oauth';
import { installStaleChunkRecovery } from '@/lib/stale-chunk-reload';

// Watch for a lazily-imported screen whose code the host no longer serves — the state a tab is
// left in when a *different* tab applies an update and the newly-activated worker drops the old
// build's chunks (#279). Subscribed before the app mounts so even the first route is covered;
// the tab reloads onto the current build rather than white-screening.
installStaleChunkRecovery();

// Complete an in-progress Google Drive sign-in *before* the hash router mounts: this lifts
// any OAuth token fragment out of the URL (storing the token) so the router never tries to
// route it, then rewrites the location to the Sync screen. A no-op on an ordinary load.
completeGoogleAuthRedirect();

// Project the persisted appearance (mode + accent + OLED + high-contrast + animation level +
// holographic/collector-card flair) onto the document before first paint (no flash). The store
// hydrates synchronously from localStorage, so this reflects the saved choice.
{
  const s = usePreferencesStore.getState();
  applyAppearance({
    mode: s.mode,
    accent: s.accent,
    oledDark: s.oledDark,
    highContrast: s.highContrast,
    animationLevel: s.animationLevel,
    holographicCards: s.holographicCards,
    gamifyCards: s.gamifyCards,
    customAccent: { enabled: s.customAccentEnabled, hue: s.customAccentHue },
    surfaceStyle: s.surfaceStyle,
  });
}

// Apply any hidden date override before the first render, for the same reason the appearance is
// projected above: the date-driven queries (expiring soon, due for service, dead stock) evaluate
// as the app mounts, so an offset applied later would leave them answering for the wrong day.
// A no-op — and the real clock — unless the override has been set from the hidden lab screen.
startLabClock();

// Correct a *wrong* device clock before the first render, for exactly the same reason (#326):
// those same date-driven queries would otherwise answer on a system clock that may be days out,
// marking unexpired stock expired and firing maintenance early. The persisted correction applies
// synchronously; a fresh measurement refines it in the background without blocking boot.
startClockSkew();

// Watch for changes to the preferences the user has chosen to share between devices (#382), so each
// one is published with the timestamp of the change that made it rather than the time some later
// sync noticed it. Subscribed here — before the app mounts — for the same reason the recovery hook
// above is: a preference can be changed from the very first screen. A no-op, and not a single
// query, until settings sync is switched on.
startSettingsSync();

const rootElement = document.getElementById('root');
if (!rootElement) {
  throw new Error('itemGubbins could not start: #root element is missing from the document.');
}

createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
