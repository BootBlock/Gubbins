import { describe, expect, it } from 'vitest';
import { findFile, isNotFound } from './opfs-move';

describe('isNotFound', () => {
  it.each([
    ['a DOMException', new DOMException('No such file.', 'NotFoundError')],
    ['the same shape from a host that has no DOMException', { name: 'NotFoundError' }],
  ])('is true for %s', (_, error) => {
    expect(isNotFound(error)).toBe(true);
  });

  it.each([
    ['a file that cannot be read', new DOMException('In use.', 'NoModificationAllowedError')],
    ['another error that mentions it', new Error('NotFoundError')],
    ['nothing at all', null],
  ])('is false for %s', (_, error) => {
    expect(isNotFound(error)).toBe(false);
  });
});

it('reports a file that cannot be read, instead of calling it absent', async () => {
  const failing = (name: string) =>
    ({
      getFileHandle: () => Promise.reject(new DOMException('', name)),
    }) as unknown as FileSystemDirectoryHandle;
  expect(await findFile(failing('NotFoundError'), 'a')).toBeNull();
  await expect(findFile(failing('NotAllowedError'), 'a')).rejects.toMatchObject({ name: 'NotAllowedError' });
});
