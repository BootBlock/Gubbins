import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repoPath } from '../test/repo-path';
import { FORMER_SWEEP_HELD, STORAGE_ADOPTED_KEY, completeStorageAdoption } from './former-name';

/**
 * `public/adopt-gubbins-storage.js` is a plain static asset, so nothing else would run it. It is
 * read from disk and evaluated against the test environment's own `localStorage`.
 */
const SOURCE = readFileSync(repoPath(import.meta.dirname, 'public', 'adopt-gubbins-storage.js'), 'utf8');
const run = () => new Function(SOURCE)();
const stored = () =>
  Object.fromEntries(Object.keys(localStorage).map((key) => [key, localStorage.getItem(key)]));

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe('adopting the settings saved under the former name', () => {
  it('carries every old key across and leaves other keys alone', () => {
    localStorage.setItem('gubbins:layout', 'a');
    localStorage.setItem('gubbins:preferences', 'b');
    localStorage.setItem('another-app', 'c');
    run();
    completeStorageAdoption();
    expect(stored()).toEqual({
      'itemgubbins:layout': 'a',
      'itemgubbins:preferences': 'b',
      'another-app': 'c',
      [STORAGE_ADOPTED_KEY]: '1',
    });
  });

  it('takes what an old tab saved last, until the adoption is complete', () => {
    localStorage.setItem('gubbins:layout', 'first');
    run();
    localStorage.setItem('gubbins:layout', 'later');
    run();
    expect(localStorage.getItem('itemgubbins:layout')).toBe('later');
  });

  it('never replaces a setting once the adoption is complete', () => {
    run();
    completeStorageAdoption();
    localStorage.setItem('itemgubbins:layout', 'current');
    localStorage.setItem('gubbins:layout', 'from an old copy of the app');
    run();
    expect(localStorage.getItem('itemgubbins:layout')).toBe('current');
  });

  it('keeps an old setting that was never copied', () => {
    localStorage.setItem('gubbins:layout', 'the only copy');
    completeStorageAdoption();
    expect(localStorage.getItem('gubbins:layout')).toBe('the only copy');
  });

  it('leaves the hold on the sweep of the old build where it is, even when there is no room', () => {
    // It protects photos that did not move, and a start that was closed can have left it.
    localStorage.setItem('gubbins:last-orphan-sweep', FORMER_SWEEP_HELD);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('Full.', 'QuotaExceededError');
    });
    run();
    vi.restoreAllMocks();
    completeStorageAdoption();
    expect(stored()).toEqual({
      'gubbins:last-orphan-sweep': FORMER_SWEEP_HELD,
      [STORAGE_ADOPTED_KEY]: '1',
    });
  });

  it('runs before the module bundle, where the stores read storage', () => {
    const html = readFileSync(repoPath(import.meta.dirname, 'index.html'), 'utf8');
    const script = html.indexOf('<script src="/adopt-gubbins-storage.js">');
    expect(script).toBeGreaterThan(-1);
    expect(script).toBeLessThan(html.indexOf('<script type="module"'));
  });
});
