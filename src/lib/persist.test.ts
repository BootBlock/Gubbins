import { globSync, readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { create } from 'zustand';
import { repoPath } from '../test/repo-path';

const KEY = 'itemgubbins:persist-test';

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
});

async function makeStore() {
  const { persist, holdStoredSettings } = await import('./persist');
  const useStore = create<{ mode: string; pageSize: number }>()(
    persist(() => ({ mode: 'dark', pageSize: 25 }), { name: KEY }),
  );
  return { useStore, holdStoredSettings };
}

describe('the persisted stores after a restore', () => {
  it('save and read as usual until then', async () => {
    localStorage.setItem(KEY, JSON.stringify({ state: { mode: 'light' }, version: 0 }));
    const { useStore } = await makeStore();
    expect(useStore.getState()).toEqual({ mode: 'light', pageSize: 25 });

    useStore.setState({ pageSize: 50 });
    expect(JSON.parse(localStorage.getItem(KEY)!).state).toEqual({ mode: 'light', pageSize: 50 });
  });

  it('leave the restored settings alone, and still work in memory', async () => {
    const { useStore, holdStoredSettings } = await makeStore();
    const restored = JSON.stringify({ state: { mode: 'light', pageSize: 100 }, version: 0 });
    localStorage.setItem(KEY, restored);
    holdStoredSettings();

    useStore.setState({ pageSize: 50 });
    useStore.persist.clearStorage();

    expect(localStorage.getItem(KEY)).toBe(restored);
    expect(useStore.getState().pageSize).toBe(50);
  });

  it('get no setting from another device over the restored ones', async () => {
    const { holdStoredSettings } = await import('./persist');
    const { usePreferencesStore } = await import('@/state/stores/usePreferencesStore');
    const { applySharedSettings, setSettingsSyncPort } =
      await import('@/features/settings/settings-sync-runtime');
    const { DEFAULT_LIVE_SETTINGS_SELECTION } = await import('@/features/settings/settings-sync');
    const preferences = 'itemgubbins:preferences';
    usePreferencesStore.setState({
      mode: 'dark',
      settingsSyncEnabled: true,
      settingsSyncGroups: DEFAULT_LIVE_SETTINGS_SELECTION,
    });
    const row = {
      id: 'a',
      store_key: preferences,
      field: 'mode',
      value: '"light"',
      created_at: 1,
      updated_at: 9,
    };
    setSettingsSyncPort({ list: async () => [row], publish: async () => {} });
    const restored = localStorage.getItem(preferences);
    expect(restored).toContain('"mode":"dark"');
    holdStoredSettings();

    expect(await applySharedSettings()).toBe(1);
    expect(localStorage.getItem(preferences)).toBe(restored);
  });

  it('are all made with this middleware', () => {
    const root = repoPath(import.meta.dirname, 'src');
    const direct = globSync('**/*.{ts,tsx}', { cwd: root })
      .map((file) => file.replace(/\\/g, '/'))
      .filter((file) => !/\.test\.tsx?$/.test(file) && file !== 'lib/persist.ts')
      .filter((file) => readFileSync(`${root}/${file}`, 'utf8').includes("from 'zustand/middleware'"));
    expect(direct).toEqual([]);
  });
});
