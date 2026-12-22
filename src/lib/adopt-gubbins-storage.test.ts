import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { repoPath } from '../test/repo-path';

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
  it('renames every old key and leaves other keys alone', () => {
    localStorage.setItem('gubbins:layout', 'a');
    localStorage.setItem('gubbins:preferences', 'b');
    localStorage.setItem('another-app', 'c');
    run();
    expect(stored()).toEqual({
      'itemgubbins:layout': 'a',
      'itemgubbins:preferences': 'b',
      'another-app': 'c',
    });
  });

  it('never replaces a setting this build has already saved', () => {
    localStorage.setItem('gubbins:layout', 'old');
    localStorage.setItem('itemgubbins:layout', 'current');
    run();
    expect(stored()).toEqual({ 'itemgubbins:layout': 'current' });
  });

  it('runs before the module bundle, where the stores read storage', () => {
    const html = readFileSync(repoPath(import.meta.dirname, 'index.html'), 'utf8');
    const script = html.indexOf('<script src="/adopt-gubbins-storage.js">');
    expect(script).toBeGreaterThan(-1);
    expect(script).toBeLessThan(html.indexOf('<script type="module"'));
  });
});
