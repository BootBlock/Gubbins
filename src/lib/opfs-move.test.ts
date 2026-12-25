// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SimulatedOpfs } from '../test/simulated-opfs';
import { findFile, isNotFound, moveFile } from './opfs-move';

afterEach(() => vi.unstubAllGlobals());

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

describe('moveFile, in a browser that must copy', () => {
  async function move(opfs: SimulatedOpfs): Promise<void> {
    opfs.move = 'none';
    opfs.install();
    const directory = await navigator.storage.getDirectory();
    await moveFile({ directory, name: 'a' }, { directory, name: 'b' });
  }
  const holding = (content: string): SimulatedOpfs => {
    const opfs = new SimulatedOpfs();
    opfs.write('a', content);
    return opfs;
  };

  it('leaves nothing under the new name when the copy fails', async () => {
    const opfs = holding('data');
    opfs.failBefore = (operation) => operation === 'write b';
    await expect(move(opfs)).rejects.toThrow('interrupted before: write b');
    expect(opfs.texts()).toEqual({ a: 'data' });
  });

  it('takes the copy away again when the original cannot be removed, so that there is only one', async () => {
    const opfs = holding('data');
    opfs.failBefore = (operation) => operation === 'remove a';
    await expect(move(opfs)).rejects.toThrow('interrupted before: remove a');
    expect(opfs.texts()).toEqual({ a: 'data' });
  });

  it('is complete when something else removed the original after the copy', async () => {
    const opfs = holding('data');
    opfs.failBefore = (operation) => {
      if (operation === 'remove a') opfs.root.entries.delete('a');
      return operation === 'remove a';
    };
    await move(opfs);
    expect(opfs.texts()).toEqual({ b: 'data' });
  });

  it('takes the copy away when the original grew since, because the copy is the older one', async () => {
    const opfs = holding('data');
    opfs.failBefore = (operation) => {
      if (operation === 'remove a') opfs.write('a', 'data and more');
      return operation === 'remove a';
    };
    await expect(move(opfs)).rejects.toThrow('interrupted before: remove a');
    expect(opfs.texts()).toEqual({ a: 'data and more' });
  });

  it.each([
    ['is shorter now', (opfs: SimulatedOpfs) => opfs.write('a', 'da')],
    ['cannot be read', (opfs: SimulatedOpfs) => void opfs.unreadable.add('a')],
  ])('keeps the copy when the original %s', async (_, change) => {
    const opfs = holding('data');
    opfs.failBefore = (operation) => {
      if (operation === 'remove a') change(opfs);
      return operation === 'remove a';
    };
    await expect(move(opfs)).rejects.toThrow('interrupted before: remove a');
    expect(opfs.texts()).toMatchObject({ b: 'data' });
  });
});
