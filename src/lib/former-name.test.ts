import { describe, expect, it } from 'vitest';
import { fromFormerName, withCurrentNames } from './former-name';

describe('names from before the rename', () => {
  it.each([
    ['gubbins-backup', 'itemgubbins-backup'],
    ['gubbins:preferences', 'itemgubbins:preferences'],
    ['database/gubbins.sqlite3', 'database/itemgubbins.sqlite3'],
    ['itemgubbins-backup', 'itemgubbins-backup'],
    ['images/gubbins.webp', 'images/gubbins.webp'],
    ['gubbinsish', 'gubbinsish'],
  ])('reads %s as %s', (name, expected) => {
    expect(fromFormerName(name)).toBe(expected);
  });

  it('keeps the old key beside the current one, and lets a current value win', () => {
    expect(withCurrentNames({ 'gubbins:a': 1, 'gubbins:b': 2, 'itemgubbins:b': 3, c: 4 })).toEqual({
      'gubbins:a': 1,
      'itemgubbins:a': 1,
      'gubbins:b': 2,
      'itemgubbins:b': 3,
      c: 4,
    });
  });
});
